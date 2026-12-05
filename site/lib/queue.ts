import { and, eq, sql } from "drizzle-orm";
import type { Db } from "@/lib/db";
import { bots, botVersions, jobs, runs } from "@/lib/db/schema";

export type Job = typeof jobs.$inferSelect;
export type JobKind = Job["kind"];

/** Matches a job costs: placement = 1 check + 5 series x 2; background = one 2-match series. */
export const PLACEMENT_MATCHES = 11;
export const BACKGROUND_MATCHES = 2;
export const MAX_RUNNING = 3;
export const STALE_MINUTES = 10;
export const MAX_ATTEMPTS = 3;
/** A job requeued (series skipped by the time box) more than this many times fails. */
export const MAX_REQUEUES = 5;
export const FAIL_REASON = "could not be run";
/** pg_advisory_xact_lock key serialising startRun's count-then-insert. */
const RUN_SLOT_LOCK = 4_172_301;

/** Inserts a placement job (priority 0, ahead of all background work). Accepts a transaction. */
export async function enqueuePlacement(db: Db, versionId: string): Promise<void> {
  const [row] = await db
    .select({ env: bots.env })
    .from(botVersions)
    .innerJoin(bots, eq(bots.id, botVersions.botId))
    .where(eq(botVersions.id, versionId));
  if (!row) throw new Error(`unknown version ${versionId}`);
  await db.insert(jobs).values({ kind: "placement", priority: 0, env: row.env, payload: { versionId }, state: "queued" });
}

/** Inserts a background job (priority 1) for one 2-match series between two versions. */
export async function enqueueBackground(db: Db, env: string, [versionA, versionB]: [string, string]): Promise<void> {
  await db.insert(jobs).values({ kind: "background", priority: 1, env, payload: { versionA, versionB }, state: "queued" });
}

/**
 * Stale claims (claimed > 10 min ago): jobs that already used MAX_ATTEMPTS fail (and a placement's
 * version fails with "could not be run"); the rest go back to the queue.
 */
async function reclaimStale(db: Db): Promise<void> {
  const stale = sql`state = 'claimed' and claimed_at < now() - make_interval(mins => ${STALE_MINUTES}::int)`;
  await db.execute(sql`
    with failed as (
      update jobs set state = 'failed', error = ${FAIL_REASON}
      where id in (select id from jobs where ${stale} and attempts >= ${MAX_ATTEMPTS}::int for update skip locked)
      returning kind, payload
    )
    update bot_versions set state = 'failed', fail_reason = ${FAIL_REASON}
    where id in (select (payload->>'versionId')::uuid from failed where kind = 'placement')
      and state in ('queued', 'placing')`);
  await db.execute(sql`
    update jobs set state = 'queued', claimed_at = null, run_id = null
    where id in (select id from jobs where ${stale} and attempts < ${MAX_ATTEMPTS}::int for update skip locked)`);
}

/**
 * Claims queued jobs for `runId` in (priority, created_at) order until the next one would push the
 * match count past `maxMatches` (always at least one job when any is queued). `kinds` restricts the
 * claim (e.g. `["placement"]` when only placement is under its budget line); the at-least-one rule
 * applies within the filter.
 *
 * One atomic statement: the innermost SELECT locks candidate rows with FOR UPDATE SKIP LOCKED, so
 * concurrent claimers on separate connections each get a disjoint prefix of the unlocked rows.
 */
export async function claimJobs(
  db: Db,
  runId: string,
  { maxMatches, kinds }: { maxMatches: number; kinds?: JobKind[] },
): Promise<Job[]> {
  await reclaimStale(db);
  if (kinds && kinds.length === 0) return [];
  const kindFilter = kinds ? sql`and j.kind in (${sql.join(kinds.map((k) => sql`${k}::job_kind`), sql`, `)})` : sql``;
  const scan = Math.max(1, Math.floor(maxMatches / BACKGROUND_MATCHES));
  const claimed = await db
    .update(jobs)
    .set({ state: "claimed", claimedAt: sql`now()`, runId, attempts: sql`${jobs.attempts} + 1` })
    .where(
      and(
        eq(jobs.state, "queued"),
        sql`${jobs.id} in (
          select id from (
            select c.id,
              sum(case when c.kind = 'placement' then ${PLACEMENT_MATCHES}::int else ${BACKGROUND_MATCHES}::int end)
                over (order by c.priority, c.created_at, c.id) as cum,
              row_number() over (order by c.priority, c.created_at, c.id) as rn
            from (
              select j.id, j.kind, j.priority, j.created_at from jobs j
              where j.state = 'queued' ${kindFilter}
              order by j.priority, j.created_at, j.id
              limit ${scan}::int
              for update skip locked
            ) c
          ) w
          where w.cum <= ${maxMatches}::int or w.rn = 1
        )`,
      ),
    )
    .returning();
  return claimed.sort(
    (x, y) => x.priority - y.priority || x.createdAt.getTime() - y.createdAt.getTime() || (x.id < y.id ? -1 : 1),
  );
}

/**
 * Starts a run if fewer than 3 are running; a `running` run older than 10 min is marked crashed
 * first (its budget reservation is kept). A transaction-scoped advisory lock serialises the
 * count-then-insert across connections, so concurrent callers can never exceed the cap.
 */
export async function startRun(db: Db): Promise<{ runId: string } | null> {
  return db.transaction(async (tx) => {
    await tx.execute(sql`select pg_advisory_xact_lock(${RUN_SLOT_LOCK})`);
    await tx
      .update(runs)
      .set({ state: "crashed", finishedAt: sql`now()` })
      .where(and(eq(runs.state, "running"), sql`${runs.startedAt} < now() - make_interval(mins => ${STALE_MINUTES}::int)`));
    const [{ n }] = await tx.select({ n: sql<number>`count(*)::int` }).from(runs).where(eq(runs.state, "running"));
    if (n >= MAX_RUNNING) return null;
    const [run] = await tx.insert(runs).values({ state: "running" }).returning({ id: runs.id });
    return { runId: run.id };
  });
}
