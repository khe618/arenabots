import { and, eq, gte, lt, sql } from "drizzle-orm";
import type { Db } from "@/lib/db";
import { budgetMonths, matches, runs } from "@/lib/db/schema";
import { HALT_NOTICE, runnerHalted } from "@/lib/runner/halt";

export type RunKind = "placement" | "background";

const DEFAULT_CPU_MS = 18_000_000;
const DEFAULT_CREATIONS = 5000;

function envNumber(name: string, fallback: number): number {
  const raw = process.env[name];
  const n = raw === undefined || raw.trim() === "" ? NaN : Number(raw);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

/** Monthly sandbox allowance from SANDBOX_CPU_MS_MONTH / SANDBOX_CREATIONS_MONTH. */
export function allowance(): { cpuMs: number; creations: number } {
  return {
    cpuMs: envNumber("SANDBOX_CPU_MS_MONTH", DEFAULT_CPU_MS),
    creations: envNumber("SANDBOX_CREATIONS_MONTH", DEFAULT_CREATIONS),
  };
}

/** UTC 'YYYY-MM'. */
export function monthKey(d: Date): string {
  return d.toISOString().slice(0, 7);
}

function nextMonthStart(now: Date): Date {
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1));
}

function fractionOfMonthElapsed(now: Date): number {
  const start = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1);
  const end = nextMonthStart(now).getTime();
  return Math.min(1, Math.max(0, (now.getTime() - start) / (end - start)));
}

/** Fraction of the allowance a run of `kind` may have used before it is refused. */
export function line(kind: RunKind, now: Date): number {
  return kind === "placement" ? 0.95 : 0.8 * fractionOfMonthElapsed(now) + 0.02;
}

async function monthRow(db: Db, month: string) {
  const [row] = await db.select().from(budgetMonths).where(eq(budgetMonths.month, month));
  return row ?? { month, cpuMs: 0, creations: 0, spentUntilReset: false };
}

/**
 * True when the month is not marked spent and both meters (CPU, creations) are under the line.
 * Check-then-act: canRun and reserve are separate statements, so concurrent runners can overshoot
 * the line by at most MAX_RUNNING (3) reservations, since startRun caps running runs at 3.
 */
export async function canRun(db: Db, kind: RunKind, now: Date): Promise<boolean> {
  const row = await monthRow(db, monthKey(now));
  if (row.spentUntilReset) return false;
  const a = allowance();
  const f = line(kind, now);
  return row.cpuMs < f * a.cpuMs && row.creations < f * a.creations;
}

/** Adds to the month's meters atomically (upsert). */
async function addToMonth(db: Db, month: string, cpuMs: number, creations: number) {
  await db
    .insert(budgetMonths)
    .values({ month, cpuMs, creations })
    .onConflictDoUpdate({
      target: budgetMonths.month,
      set: {
        cpuMs: sql`${budgetMonths.cpuMs} + excluded.cpu_ms`,
        creations: sql`${budgetMonths.creations} + excluded.creations`,
      },
    });
}

/** Records sandbox usage outside a run (e.g. a runner snapshot build) against `now`'s month. */
export async function recordUsage(db: Db, now: Date, cpuMs: number, creations: number): Promise<void> {
  await addToMonth(db, monthKey(now), Math.round(cpuMs), creations);
}

/**
 * Reserves `cpuMs` and one sandbox creation against the month the run started in. The
 * reservation stays in place if the run crashes; `trueUp` corrects it on a clean finish.
 * Not gated: callers check `canRun` first; the overshoot is bounded by the 3-run cap (see canRun).
 */
export async function reserve(db: Db, runId: string, cpuMs: number): Promise<void> {
  await db.transaction(async (tx) => {
    const [run] = await tx
      .update(runs)
      .set({ reservedCpuMs: sql`${runs.reservedCpuMs} + ${cpuMs}` })
      .where(eq(runs.id, runId))
      .returning({ startedAt: runs.startedAt });
    if (!run) throw new Error(`unknown run ${runId}`);
    await addToMonth(tx, monthKey(run.startedAt), cpuMs, 1);
  });
}

/** Replaces the run's reservation (or previous true-up) with `actualCpuMs` in the month's meter. */
export async function trueUp(db: Db, runId: string, actualCpuMs: number): Promise<void> {
  await db.transaction(async (tx) => {
    const [run] = await tx.select().from(runs).where(eq(runs.id, runId)).for("update");
    if (!run) throw new Error(`unknown run ${runId}`);
    const delta = actualCpuMs - (run.actualCpuMs ?? run.reservedCpuMs);
    await tx.update(runs).set({ actualCpuMs }).where(eq(runs.id, runId));
    if (delta !== 0) await addToMonth(tx, monthKey(run.startedAt), delta, 0);
  });
}

/** Marks the month spent (e.g. after a sandbox quota error): nothing runs until next month. */
export async function markSpent(db: Db, now: Date): Promise<void> {
  await db
    .insert(budgetMonths)
    .values({ month: monthKey(now), spentUntilReset: true })
    .onConflictDoUpdate({ target: budgetMonths.month, set: { spentUntilReset: true } });
}

/**
 * Non-null when placement cannot run: the runner is paused on a stale snapshot, or the month's
 * budget is spent (names the first day of next month, UTC).
 */
export async function budgetNotice(db: Db, now: Date, snapshotId = process.env.RUNNER_SNAPSHOT_ID): Promise<string | null> {
  if (await runnerHalted(db, snapshotId)) return HALT_NOTICE;
  if (await canRun(db, "placement", now)) return null;
  const next = nextMonthStart(now).toISOString().slice(0, 10);
  return `The monthly compute budget is spent. Your bot is queued and will be placed after the reset on ${next} (UTC).`;
}

export async function usageSummary(
  db: Db,
  now: Date,
): Promise<{ matchesToday: number; cpuFraction: number; creationsFraction: number }> {
  const dayStart = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
  const dayEnd = new Date(dayStart.getTime() + 24 * 3600 * 1000);
  const [{ n }] = await db
    .select({ n: sql<number>`count(*)::int` })
    .from(matches)
    .where(and(gte(matches.playedAt, dayStart), lt(matches.playedAt, dayEnd)));
  const row = await monthRow(db, monthKey(now));
  const a = allowance();
  return { matchesToday: n, cpuFraction: row.cpuMs / a.cpuMs, creationsFraction: row.creations / a.creations };
}
