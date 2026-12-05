import { describe, expect, it, vi } from "vitest";
import { eq, sql } from "drizzle-orm";
import { makeTestDb } from "@/lib/db/test-db";
import type { Db } from "@/lib/db";
import { botVersions, budgetMonths, jobs, matches, ratingEvents, runs, series, users, bots } from "@/lib/db/schema";
import { memoryBlobStore } from "@/lib/blob";
import { envs } from "@/lib/envs";
import { claimJobs, enqueueBackground, enqueuePlacement, startRun, MAX_ATTEMPTS, MAX_REQUEUES, FAIL_REASON } from "@/lib/queue";
import { recordResults, type RunPlan } from "@/lib/runner/record";
import { rateMatch, type Rating } from "@/lib/rating";
import { createHash, randomUUID } from "node:crypto";
import { DRIVER_MAX_MS, driverTimeoutMs, QuotaError, SANDBOX_VCPUS, StaleSnapshotError, withCpu, type Driver } from "@/lib/runner/driver";
import { budgetNotice } from "@/lib/budget";
import { HALT_NOTICE } from "@/lib/runner/halt";
import { CORRUPT_REASON, runOnce, reservationMs, TIME_BOX_S } from "@/lib/runner/run";
import { seed } from "@/scripts/seed";

const ENV = envs()[0];

type JobItem = { id: string; kind: "check" | "series"; bot?: string; bots?: string[]; names?: string[]; seeds?: number[] };

/** A driver that answers from job.json without running anything. */
function fakeDriver(opts: { checkOk?: boolean; playSeries?: number; fail?: Error; onRun?: () => void; errorIf?: (it: JobItem) => boolean } = {}) {
  const seen: { job: { env: string; env_version: string; items: JobItem[] }; files: string[]; timeBoxS: number }[] = [];
  const driver: Driver = {
    async run(files, timeBoxS) {
      const job = JSON.parse(new TextDecoder().decode(files.get("job.json")!));
      seen.push({ job, files: [...files.keys()], timeBoxS });
      opts.onRun?.();
      if (opts.fail) throw opts.fail;
      const replays = new Map<string, Uint8Array>();
      let played = 0;
      const items = (job.items as JobItem[]).map((it) => {
        if (opts.errorIf?.(it)) return { id: it.id, kind: it.kind, status: "error", error: "RuntimeError: boom", ...(it.kind === "series" ? { matches: [] } : {}) };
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
    const r = await runOnce(db, blob, driver, new Date(), { clock: () => 0 });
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
    expect(run).toMatchObject({ state: "done", actualCpuMs: 1234, reservedCpuMs: reservationMs(TIME_BOX_S) });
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
      const r = await runOnce(db, blob, fakeDriver({ fail: new Error("harness died") }).driver, new Date(), { clock: () => 0 });
      expect(r.ran).toBe(true);
      expect(r.error).toMatch(/harness died/);
    }
    const rs = await db.select().from(runs);
    expect(rs.every((x) => x.state === "crashed")).toBe(true);
    expect(rs[0].reservedCpuMs).toBe(reservationMs(TIME_BOX_S)); // reservation kept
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

  // Two runs sharing a house opponent, recorded one after the other. PGlite has one connection, so
  // this cannot interleave the transactions and exercise the FOR UPDATE lock itself; it checks the
  // ratings and that the shared version's rating-event chain is continuous.
  it("ratings of a house opponent shared by two runs form a continuous chain", async () => {
    const { db } = await setup();
    const [house] = await db.select().from(bots).where(eq(bots.isHouse, true)).limit(1);
    const houseV = house.activeVersionId!;
    const mk = async (login: string, gh: number) => {
      const [u] = await db.insert(users).values({ githubId: gh, login }).returning();
      const [b] = await db.insert(bots).values({ userId: u.id, env: ENV.name, name: login }).returning();
      const [v] = await db.insert(botVersions).values({ botId: b.id, number: 1, state: "active" }).returning();
      return v.id;
    };
    const p1 = await mk("p1", 11);
    const p2 = await mk("p2", 12);
    await db.delete(jobs); // drop the fixture placement
    await enqueueBackground(db, ENV.name, [p1, houseV]);
    await enqueueBackground(db, ENV.name, [p2, houseV]);
    const r1 = (await startRun(db))!.runId;
    const r2 = (await startRun(db))!.runId;
    const [j1] = await claimJobs(db, r1, { maxMatches: 2 });
    const [j2] = await claimJobs(db, r2, { maxMatches: 2 });
    const plan = (runId: string, job: typeof j1, a: string): RunPlan => ({
      runId, env: ENV.name, envVersion: ENV.version, replaySchema: ENV.replay_schema,
      items: [{ id: randomUUID(), kind: "series", jobId: job.id, seriesKind: "background", versionA: a, versionB: houseV, seeds: [1, 2], matchIds: [randomUUID(), randomUUID()] }],
    });
    const res = (pl: RunPlan, winners: (0 | 1 | null)[]) => ({
      items: [{ id: pl.items[0].id, kind: "series", status: "done", matches: winners.map((w, i) => ({ k: i + 1, winner: w, reason: "ko", swapped: i === 1, stats: {}, bot_time_s: [0, 0], timeouts: [0, 0], forfeits: [false, false], replay: null })) }],
    });
    // Both plans were built (and their runs started) before either recorded.
    const pl1 = plan(r1, j1, p1);
    const pl2 = plan(r2, j2, p2);
    await recordResults(db, pl1, [j1], res(pl1, [0, 1]));
    await recordResults(db, pl2, [j2], res(pl2, [1, null]));

    // Expected: all four matches applied in sequence to the house version.
    const d: Rating = { mu: 25, sigma: 25 / 3 };
    let h = d, a1 = d, a2 = d;
    for (const w of [0, 1] as const) [a1, h] = rateMatch(a1, h, w);
    for (const w of [1, null] as const) [a2, h] = rateMatch(a2, h, w);
    const hv = await version(db, houseV);
    expect(hv.mu).toBeCloseTo(h.mu, 4); // real (float4) columns
    expect(hv.sigma).toBeCloseTo(h.sigma, 4); // real (float4) columns
    expect(hv.games).toBe(4);
    expect((await version(db, p2)).mu).toBeCloseTo(a2.mu, 4); // real (float4) columns

    // The house version's rating events form one unbroken chain from the default.
    const evs = await db.select().from(ratingEvents).where(eq(ratingEvents.versionId, houseV));
    expect(evs).toHaveLength(4);
    let cur = d;
    const left = [...evs];
    while (left.length) {
      const i = left.findIndex((e) => Math.abs(e.muBefore - cur.mu) < 1e-5 && Math.abs(e.sigmaBefore - cur.sigma) < 1e-5);
      expect(i).toBeGreaterThanOrEqual(0);
      cur = { mu: left[i].mu, sigma: left[i].sigma };
      left.splice(i, 1);
    }
    expect(cur.mu).toBeCloseTo(hv.mu, 4); // real (float4) columns
  });

  it("the play box is per run: no env call starts with under 20 s left; its jobs return unpenalised", async () => {
    const { db, blob, versionId } = await setup();
    const [house] = await db.select().from(bots).where(eq(bots.isHouse, true)).limit(1);
    await enqueueBackground(db, "zz-second-env", [house.activeVersionId!, house.activeVersionId!]);
    let t = 0;
    const { driver, seen } = fakeDriver({ onRun: () => (t += 170_000) });
    const r = await runOnce(db, blob, driver, new Date(), { clock: () => t });
    expect(r.error).toBeUndefined();
    expect(seen).toHaveLength(1);
    expect(seen[0].timeBoxS).toBe(TIME_BOX_S);
    for (const call of seen) expect((call.job as unknown as { time_box_s: number }).time_box_s).toBe(call.timeBoxS);
    expect((await version(db, versionId)).state).toBe("active");
    const [other] = await db.select().from(jobs).where(eq(jobs.env, "zz-second-env"));
    expect(other).toMatchObject({ state: "queued", attempts: 0, runId: null, claimedAt: null });
    expect(r.more).toBe(true);
    expect(driverTimeoutMs(TIME_BOX_S)).toBe(270_000);
    expect(DRIVER_MAX_MS).toBeLessThan(300_000);
  });

  it(`a placement skipped more than ${MAX_REQUEUES} times fails with "${FAIL_REASON}"`, async () => {
    const { db, blob, versionId } = await setup();
    for (let i = 0; i < MAX_REQUEUES; i++) {
      await runOnce(db, blob, fakeDriver({ playSeries: 0 }).driver, new Date());
      expect((await version(db, versionId)).state).toBe("placing");
      expect((await db.select().from(jobs))[0]).toMatchObject({ state: "queued", requeues: i + 1, attempts: 0 });
    }
    await runOnce(db, blob, fakeDriver({ playSeries: 0 }).driver, new Date());
    expect((await db.select().from(jobs))[0]).toMatchObject({ state: "failed", error: FAIL_REASON });
    expect(await version(db, versionId)).toMatchObject({ state: "failed", failReason: FAIL_REASON });
  });

  it("returns a short error line to the caller", async () => {
    const { db, blob } = await setup();
    const long = "ladder job exited with 1: " + "x".repeat(3000) + "\nTraceback...\n" + "y".repeat(1000);
    const r = await runOnce(db, blob, fakeDriver({ fail: new Error(long) }).driver, new Date());
    expect(r.error!.length).toBeLessThanOrEqual(200);
    expect(r.error).not.toMatch(/\n/);
    expect(r.error).toMatch(/^ladder job exited with 1/);
  });
});

describe("runner: failures that stay with their own job", () => {
  /** Two active user bots with blobs and one background job between them. */
  async function withBackground(db: Db, blob: ReturnType<typeof memoryBlobStore>) {
    const ids: string[] = [];
    for (const [login, gh] of [["dan", 21], ["eve", 22]] as const) {
      const [u] = await db.insert(users).values({ githubId: gh, login }).returning();
      const [b] = await db.insert(bots).values({ userId: u.id, env: ENV.name, name: login }).returning();
      const [v] = await db.insert(botVersions).values({ botId: b.id, number: 1, blobPath: `bots/${login}.zip`, state: "active" }).returning();
      await blob.put(`bots/${login}.zip`, new Uint8Array([80, 75, 5, 6, gh]));
      ids.push(v.id);
    }
    await enqueueBackground(db, ENV.name, [ids[0], ids[1]]);
    const [job] = await db.select().from(jobs).where(eq(jobs.kind, "background"));
    return { ids, jobId: job.id };
  }
  const isPair = (ids: string[]) => (it: JobItem) => it.kind === "series" && ids.every((id) => it.bots!.includes(`bots/${id}.zip`));

  it("an error item fails only the job that owns it; the run's other jobs record normally", async () => {
    const { db, blob, versionId } = await setup();
    const { ids, jobId } = await withBackground(db, blob);
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    const r = await runOnce(db, blob, fakeDriver({ errorIf: isPair(ids) }).driver, new Date());
    expect(r.error).toBeUndefined();
    expect((await db.select().from(runs))[0].state).toBe("done");
    expect(await version(db, versionId)).toMatchObject({ state: "active", games: 10 });
    const bg = async () => (await db.select().from(jobs).where(eq(jobs.id, jobId)))[0];
    expect(await bg()).toMatchObject({ state: "queued", attempts: 1, runId: null, claimedAt: null });
    expect(await db.select().from(series).where(eq(series.kind, "background"))).toHaveLength(0);

    for (let i = 2; i <= MAX_ATTEMPTS; i++) await runOnce(db, blob, fakeDriver({ errorIf: isPair(ids) }).driver, new Date());
    expect(await bg()).toMatchObject({ state: "failed", error: FAIL_REASON, attempts: MAX_ATTEMPTS });
    expect((await version(db, ids[0])).state).toBe("active"); // a background job never fails a version
    err.mockRestore();
  });

  it("a placement series error keeps the other series and replays only the missing one", async () => {
    const { db, blob, versionId } = await setup();
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    let n = 0;
    await runOnce(db, blob, fakeDriver({ errorIf: (it) => it.kind === "series" && n++ === 2 }).driver, new Date());
    expect(await version(db, versionId)).toMatchObject({ state: "placing", games: 8 });
    expect((await db.select().from(jobs))[0]).toMatchObject({ state: "queued", attempts: 1 });
    const second = fakeDriver();
    await runOnce(db, blob, second.driver, new Date());
    expect(second.seen[0].job.items.map((i) => i.kind)).toEqual(["series"]);
    expect(await version(db, versionId)).toMatchObject({ state: "active", games: 10 });
    err.mockRestore();
  });

  it("a check error discards the placement's series and charges the attempt", async () => {
    const { db, blob, versionId } = await setup();
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    await runOnce(db, blob, fakeDriver({ errorIf: (it) => it.kind === "check" }).driver, new Date());
    expect(await version(db, versionId)).toMatchObject({ state: "placing", games: 0, checkReport: null });
    expect(await db.select().from(matches)).toHaveLength(0);
    expect((await db.select().from(jobs))[0]).toMatchObject({ state: "queued", attempts: 1 });
    err.mockRestore();
  });

  it("reserves the driver's hard ceiling on every vCPU and trues up to the measured CPU", async () => {
    const { db, blob } = await setup();
    await runOnce(db, blob, fakeDriver().driver, new Date(), { clock: () => 0 });
    const [run] = await db.select().from(runs);
    expect(run.reservedCpuMs).toBe(driverTimeoutMs(TIME_BOX_S) * SANDBOX_VCPUS);
    expect(run.actualCpuMs).toBe(1234);
    expect((await db.select().from(budgetMonths))[0].cpuMs).toBe(1234);
  });

  it("a stale snapshot releases the jobs uncharged, crashes the run and does not chain", async () => {
    const { db, blob, versionId } = await setup();
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    for (let i = 0; i < MAX_ATTEMPTS + 1; i++) {
      const r = await runOnce(db, blob, fakeDriver({ fail: new StaleSnapshotError("env_version mismatch") }).driver, new Date());
      expect(r).toMatchObject({ ran: true, more: false });
      expect(r.error).toMatch(/stale/);
    }
    expect((await db.select().from(jobs))[0]).toMatchObject({ state: "queued", attempts: 0, runId: null });
    expect((await version(db, versionId)).state).toBe("placing");
    expect((await db.select().from(runs)).every((x) => x.state === "crashed")).toBe(true);
    expect(err.mock.calls.some((c) => /snapshot is stale/.test(String(c[0])))).toBe(true);
    err.mockRestore();
  });

  it("a stale snapshot trues up to the CPU it used and halts the runner until the snapshot id changes", async () => {
    const { db, blob, versionId } = await setup();
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    const stale = fakeDriver({ fail: withCpu(new StaleSnapshotError("env_version mismatch"), 4321) });
    const r = await runOnce(db, blob, stale.driver, new Date(), { snapshotId: "snap_1" });
    expect(r).toMatchObject({ ran: true, more: false });
    const [run] = await db.select().from(runs);
    expect(run).toMatchObject({ state: "crashed", actualCpuMs: 4321 });
    expect((await db.select().from(budgetMonths))[0]).toMatchObject({ cpuMs: 4321, creations: 1 });
    expect(await budgetNotice(db, new Date(), "snap_1")).toBe(HALT_NOTICE);

    const again = fakeDriver();
    expect(await runOnce(db, blob, again.driver, new Date(), { snapshotId: "snap_1" })).toEqual({ ran: false, more: false });
    expect(again.seen).toHaveLength(0);
    expect(await db.select().from(runs)).toHaveLength(1);

    const rebuilt = fakeDriver();
    expect(await runOnce(db, blob, rebuilt.driver, new Date(), { snapshotId: "snap_2" })).toMatchObject({ ran: true });
    expect(rebuilt.seen).toHaveLength(1);
    expect((await version(db, versionId)).state).toBe("active");
    expect(await budgetNotice(db, new Date(), "snap_2")).toBeNull();
    err.mockRestore();
  });

  it("a failure before any sandbox existed trues the CPU up to 0 (the creation still counts)", async () => {
    const { db, blob } = await setup();
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    await runOnce(db, blob, fakeDriver({ fail: withCpu(new Error("sandbox create failed: 500"), 0) }).driver, new Date());
    expect((await db.select().from(runs))[0]).toMatchObject({ state: "crashed", actualCpuMs: 0 });
    expect((await db.select().from(budgetMonths))[0]).toMatchObject({ cpuMs: 0, creations: 1 });
    expect((await db.select().from(jobs))[0]).toMatchObject({ state: "queued", attempts: 1 });
    err.mockRestore();
  });

  it("a zip that does not match its sha256 fails its version and closes the jobs it is in, unplayed", async () => {
    const { db, blob, versionId } = await setup();
    const { ids, jobId } = await withBackground(db, blob);
    await db.update(botVersions).set({ sha256: "0".repeat(64) }).where(eq(botVersions.id, versionId));
    await db.update(botVersions).set({ sha256: "f".repeat(64) }).where(eq(botVersions.id, ids[1]));
    // The good one matches: hashes are compared on the bytes actually fetched.
    const good = createHash("sha256").update(new Uint8Array([80, 75, 5, 6, 21])).digest("hex");
    await db.update(botVersions).set({ sha256: good }).where(eq(botVersions.id, ids[0]));
    const { driver, seen } = fakeDriver();
    await runOnce(db, blob, driver, new Date());
    expect(seen).toHaveLength(0);
    expect(await version(db, versionId)).toMatchObject({ state: "failed", failReason: CORRUPT_REASON });
    expect(await version(db, ids[1])).toMatchObject({ state: "failed", failReason: CORRUPT_REASON });
    expect((await version(db, ids[0])).state).toBe("active");
    for (const j of await db.select().from(jobs)) expect(j).toMatchObject({ state: "done", error: CORRUPT_REASON });
    expect(jobId).toBeTruthy();
  });

  it("finishes the run before uploading replays, uploads in parallel, and logs failed uploads", async () => {
    const { db, blob } = await setup();
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    const states: string[] = [];
    let inFlight = 0;
    let maxInFlight = 0;
    const put = blob.put.bind(blob);
    blob.put = async (path, body) => {
      if (path.startsWith("replays/")) {
        const nth = states.push("?") - 1;
        states[nth] = (await db.select().from(runs))[0].state;
        inFlight++;
        maxInFlight = Math.max(maxInFlight, inFlight);
        await new Promise((r) => setTimeout(r, 5));
        inFlight--;
        if (nth === 0) throw new Error("blob down");
      }
      return put(path, body);
    };
    const r = await runOnce(db, blob, fakeDriver().driver, new Date());
    expect(r.error).toBeUndefined();
    expect(states).toHaveLength(10);
    expect(states.every((x) => x === "done")).toBe(true);
    expect(maxInFlight).toBeGreaterThan(1);
    expect(err.mock.calls.some((c) => String(c[0]).startsWith("replay upload failed"))).toBe(true);
    err.mockRestore();
  });
});
