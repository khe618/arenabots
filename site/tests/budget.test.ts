import { afterEach, describe, expect, it, vi } from "vitest";
import { eq } from "drizzle-orm";
import { addBot, addMatch, freshDb } from "./fixtures";
import { budgetMonths, runs } from "@/lib/db/schema";
import { allowance, budgetNotice, canRun, markSpent, monthKey, reserve, trueUp, usageSummary } from "@/lib/budget";
import { startRun } from "@/lib/queue";
import type { Db } from "@/lib/db";

const A = allowance();
const DAY1 = new Date("2026-12-01T01:00:00Z");
const DAY16 = new Date("2026-12-16T12:00:00Z");
const setUsage = (db: Db, cpuMs: number, creations = 0, month = "2026-12") =>
  db.insert(budgetMonths).values({ month, cpuMs, creations }).onConflictDoUpdate({ target: budgetMonths.month, set: { cpuMs, creations } });

afterEach(() => vi.unstubAllEnvs());

describe("budget", () => {
  it("allowance defaults and reads env vars", () => {
    expect(A).toEqual({ cpuMs: 18_000_000, creations: 5000 });
    vi.stubEnv("SANDBOX_CPU_MS_MONTH", "1000");
    vi.stubEnv("SANDBOX_CREATIONS_MONTH", "10");
    expect(allowance()).toEqual({ cpuMs: 1000, creations: 10 });
  });

  it("month key is UTC YYYY-MM", () => {
    expect(monthKey(new Date("2026-12-31T23:30:00-05:00"))).toBe("2027-01");
  });

  it("background is allowed on day 1 under the burst and refused once over the paced line", async () => {
    const db = await freshDb();
    expect(await canRun(db, "background", DAY1)).toBe(true);
    await setUsage(db, 0.015 * A.cpuMs);
    expect(await canRun(db, "background", DAY1)).toBe(true);
    await setUsage(db, 0.03 * A.cpuMs); // over 0.02 + 0.8 * (1h / 31d)
    expect(await canRun(db, "background", DAY1)).toBe(false);
    expect(await canRun(db, "placement", DAY1)).toBe(true);
    // Mid-month the paced line is ~0.02 + 0.8 * 0.5 = 0.42.
    await setUsage(db, 0.4 * A.cpuMs);
    expect(await canRun(db, "background", DAY16)).toBe(true);
    await setUsage(db, 0.43 * A.cpuMs);
    expect(await canRun(db, "background", DAY16)).toBe(false);
  });

  it("applies the creations meter too", async () => {
    const db = await freshDb();
    await setUsage(db, 0, 0.03 * A.creations);
    expect(await canRun(db, "background", DAY1)).toBe(false);
    await setUsage(db, 0, 0.96 * A.creations);
    expect(await canRun(db, "placement", DAY1)).toBe(false);
  });

  it("placement is allowed up to 95%", async () => {
    const db = await freshDb();
    await setUsage(db, 0.94 * A.cpuMs);
    expect(await canRun(db, "placement", DAY16)).toBe(true);
    await setUsage(db, 0.95 * A.cpuMs);
    expect(await canRun(db, "placement", DAY16)).toBe(false);
  });

  it("markSpent refuses both", async () => {
    const db = await freshDb();
    await markSpent(db, DAY16);
    expect(await canRun(db, "placement", DAY16)).toBe(false);
    expect(await canRun(db, "background", DAY16)).toBe(false);
    // Next month starts fresh.
    expect(await canRun(db, "placement", new Date("2027-01-01T00:00:00Z"))).toBe(true);
  });

  it("reserve then trueUp releases the unused reservation", async () => {
    const db = await freshDb();
    const run = (await startRun(db))!;
    await reserve(db, run.runId, 600_000);
    const [r] = await db.select().from(runs).where(eq(runs.id, run.runId));
    const month = monthKey(r.startedAt);
    let [m] = await db.select().from(budgetMonths).where(eq(budgetMonths.month, month));
    expect(m).toMatchObject({ cpuMs: 600_000, creations: 1 });
    expect(r.reservedCpuMs).toBe(600_000);
    await trueUp(db, run.runId, 150_000);
    [m] = await db.select().from(budgetMonths).where(eq(budgetMonths.month, month));
    expect(m).toMatchObject({ cpuMs: 150_000, creations: 1 });
    const [r2] = await db.select().from(runs).where(eq(runs.id, run.runId));
    expect(r2.actualCpuMs).toBe(150_000);
    // Calling trueUp again does not double-count.
    await trueUp(db, run.runId, 200_000);
    [m] = await db.select().from(budgetMonths).where(eq(budgetMonths.month, month));
    expect(m.cpuMs).toBe(200_000);
  });

  it("budgetNotice names next month's first day when placement cannot run", async () => {
    const db = await freshDb();
    expect(await budgetNotice(db, DAY16)).toBeNull();
    await setUsage(db, 0.96 * A.cpuMs);
    expect(await budgetNotice(db, DAY16)).toContain("2027-01-01");
    await setUsage(db, 0);
    await markSpent(db, DAY16);
    expect(await budgetNotice(db, DAY16)).toContain("2027-01-01");
  });

  it("usageSummary counts today's matches and meter fractions", async () => {
    const db = await freshDb();
    const a = await addBot(db, { name: "a" });
    const b = await addBot(db, { name: "b" });
    await addMatch(db, a.version.id, b.version.id, new Date("2026-12-16T00:10:00Z"));
    await addMatch(db, a.version.id, b.version.id, new Date("2026-12-16T11:00:00Z"));
    await addMatch(db, a.version.id, b.version.id, new Date("2026-12-15T23:59:00Z"));
    await setUsage(db, 0.25 * A.cpuMs, 0.5 * A.creations);
    expect(await usageSummary(db, DAY16)).toEqual({ matchesToday: 2, cpuFraction: 0.25, creationsFraction: 0.5 });
  });
});

describe("recordUsage", () => {
  it("adds CPU and creations to the month's meters", async () => {
    const { recordUsage } = await import("@/lib/budget");
    const db = await freshDb();
    const now = new Date(Date.UTC(2026, 11, 4));
    await recordUsage(db, now, 5000, 1);
    await recordUsage(db, now, 250, 1);
    const [row] = await db.select().from(budgetMonths).where(eq(budgetMonths.month, "2026-12"));
    expect(row).toMatchObject({ cpuMs: 5250, creations: 2 });
  });
});
