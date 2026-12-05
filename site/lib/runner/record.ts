import { and, eq, gt, inArray, ne, sql } from "drizzle-orm";
import type { Db } from "@/lib/db";
import { bots, botVersions, jobs, matches, ratingEvents, series } from "@/lib/db/schema";
import { FAIL_REASON, MAX_ATTEMPTS, MAX_REQUEUES, type Job } from "@/lib/queue";
import { rateMatch, type Rating } from "@/lib/rating";

export type PlannedCheck = { id: string; kind: "check"; jobId: string; versionId: string };
export type PlannedSeries = {
  id: string;
  kind: "series";
  jobId: string;
  seriesKind: Job["kind"];
  versionA: string;
  versionB: string;
  seeds: number[];
  /** Pre-assigned match ids, one per seed (the replay blob path is `replays/<matchId>.json.gz`). */
  matchIds: string[];
};
export type PlannedItem = PlannedCheck | PlannedSeries;

/** What the runner sent to the harness for one driver call (one env). */
export type RunPlan = { runId: string; env: string; envVersion: string; replaySchema: string; items: PlannedItem[] };

export type ReplayUpload = { from: string; to: string };

/** `skipped`: never started (time box, or the sandbox became unsafe). `error`: the harness failed on this item. */
type ItemStatus = "done" | "skipped" | "error";
type CheckResult = { id: string; kind: "check"; status: ItemStatus; ok: boolean; problems: string[]; report: unknown; error?: string };
type MatchResult = {
  k: number;
  winner: 0 | 1 | null;
  reason: string | null;
  swapped: boolean;
  stats: unknown;
  bot_time_s: [number, number];
  forfeits: [boolean, boolean];
  replay: string | null;
};
type SeriesResult = { id: string; kind: "series"; status: ItemStatus; matches: MatchResult[]; error?: string };

export const CHECK_FAIL_REASON = "failed the server-side check";

function parseResults(results: unknown): Map<string, CheckResult | SeriesResult> {
  const items = (results as { items?: unknown } | null)?.items;
  if (!Array.isArray(items)) throw new Error("results.json has no items");
  const out = new Map<string, CheckResult | SeriesResult>();
  for (const it of items as Record<string, unknown>[]) {
    if (!it || typeof it.id !== "string") throw new Error("results.json item without id");
    const status = it.status ?? "done";
    if (status !== "done" && status !== "skipped" && status !== "error") throw new Error(`bad status in ${it.id}`);
    if (it.kind === "check") {
      if (status === "done" && (typeof it.ok !== "boolean" || !Array.isArray(it.problems))) throw new Error(`bad check result ${it.id}`);
    } else if (it.kind === "series") {
      if (status !== "error" && !Array.isArray(it.matches)) throw new Error(`bad series result ${it.id}`);
      if (status !== "done") it.matches = [];
      for (const m of it.matches as MatchResult[]) {
        if (!Number.isInteger(m.k) || !(m.winner === 0 || m.winner === 1 || m.winner === null)) {
          throw new Error(`bad match result in ${it.id}`);
        }
      }
    } else {
      throw new Error(`unknown result kind ${String(it.kind)}`);
    }
    out.set(it.id, { ...it, status } as unknown as CheckResult | SeriesResult);
  }
  return out;
}

/**
 * Records one driver call's results in a single transaction: series, matches, rating events,
 * ratings and W-D-L; check failures; placement completion (activation) and requeues of jobs whose
 * series the time box skipped. An `error` item charges only the job that owns it, as a crashed run
 * charges its jobs: back to the queue, or failed (with its placement version) once it has used
 * MAX_ATTEMPTS; the job's completed series are still recorded. Jobs no longer claimed by this run
 * (e.g. reclaimed as stale) are left untouched. Returns the replays to upload (harness path -> blob path).
 */
export async function recordResults(
  db: Db,
  run: RunPlan,
  runJobs: Job[],
  results: unknown,
  replayFiles?: Set<string>,
): Promise<{ uploads: ReplayUpload[] }> {
  const byId = parseResults(results);
  const uploads: ReplayUpload[] = [];
  await db.transaction(async (tx) => {
    // Lock, in one id-ordered statement, every version this plan touches plus the currently active
    // versions of each placement version's bot (which activation may retire). Concurrent runs that
    // share opponents such as house bots therefore cannot deadlock, and rating reads the locked
    // rows: a concurrent run's committed update is always read, never overwritten.
    const touched = new Set<string>();
    for (const it of run.items) {
      if (it.kind === "check") touched.add(it.versionId);
      else {
        touched.add(it.versionA);
        touched.add(it.versionB);
      }
    }
    const placementIds = runJobs
      .filter((j) => j.kind === "placement")
      .map((j) => (j.payload as { versionId: string }).versionId);
    for (const id of placementIds) touched.add(id);
    const ratings = new Map<string, Rating>();
    if (touched.size) {
      const activeOfPlacedBots = placementIds.length
        ? sql`or (${botVersions.state} = 'active' and ${botVersions.botId} in (select bot_id from bot_versions where id in (${sql.join(placementIds.map((id) => sql`${id}::uuid`), sql`, `)})))`
        : sql``;
      const locked = await tx
        .select({ id: botVersions.id, mu: botVersions.mu, sigma: botVersions.sigma })
        .from(botVersions)
        .where(sql`${inArray(botVersions.id, [...touched])} ${activeOfPlacedBots}`)
        .orderBy(botVersions.id)
        .for("update");
      for (const v of locked) ratings.set(v.id, { mu: v.mu, sigma: v.sigma });
    }
    const ratingOf = async (id: string): Promise<Rating> => {
      const r = ratings.get(id);
      if (!r) throw new Error(`unknown version ${id}`);
      return r;
    };

    const recordSeries = async (job: Job, item: PlannedSeries, res: SeriesResult) => {
      const [s] = await tx
        .insert(series)
        .values({ env: run.env, envVersion: run.envVersion, kind: item.seriesKind, versionA: item.versionA, versionB: item.versionB, jobId: job.id })
        .returning({ id: series.id });
      for (const m of [...res.matches].sort((x, y) => x.k - y.k)) {
        const i = m.k - 1;
        const matchId = item.matchIds[i];
        const seed = item.seeds[i];
        if (matchId === undefined || seed === undefined) throw new Error(`match k=${m.k} out of range in ${item.id}`);
        const hasReplay = !!m.replay && (!replayFiles || replayFiles.has(m.replay));
        const replayPath = hasReplay ? `replays/${matchId}.json.gz` : null;
        await tx.insert(matches).values({
          id: matchId,
          seriesId: s.id,
          k: m.k,
          versionA: item.versionA,
          versionB: item.versionB,
          seed,
          winner: m.winner,
          reason: m.reason ?? null,
          swapped: !!m.swapped,
          stats: m.stats ?? null,
          botTimeA: m.bot_time_s?.[0] ?? null,
          botTimeB: m.bot_time_s?.[1] ?? null,
          forfeitA: !!m.forfeits?.[0],
          forfeitB: !!m.forfeits?.[1],
          replayPath,
          envVersion: run.envVersion,
          replaySchema: run.replaySchema,
        });
        if (replayPath) uploads.push({ from: m.replay!, to: replayPath });

        const ra = await ratingOf(item.versionA);
        const rb = await ratingOf(item.versionB);
        const [na, nb] = rateMatch(ra, rb, m.winner);
        for (const [vid, before, after, won, lost] of [
          [item.versionA, ra, na, m.winner === 0, m.winner === 1],
          [item.versionB, rb, nb, m.winner === 1, m.winner === 0],
        ] as const) {
          await tx.insert(ratingEvents).values({ versionId: vid, matchId, muBefore: before.mu, sigmaBefore: before.sigma, mu: after.mu, sigma: after.sigma });
          await tx
            .update(botVersions)
            .set({
              mu: after.mu,
              sigma: after.sigma,
              games: sql`${botVersions.games} + 1`,
              wins: sql`${botVersions.wins} + ${won ? 1 : 0}`,
              losses: sql`${botVersions.losses} + ${lost ? 1 : 0}`,
              draws: sql`${botVersions.draws} + ${m.winner === null ? 1 : 0}`,
            })
            .where(eq(botVersions.id, vid));
          ratings.set(vid, after);
        }
      }
    };

    const finishJob = (id: string, payload?: unknown) =>
      tx.update(jobs).set({ state: "done", ...(payload ? { payload } : {}) }).where(eq(jobs.id, id));
    // Skipped by the time box: back to the queue, with this claim not counted as an attempt. A job
    // skipped more than MAX_REQUEUES times fails (with its placement version) instead of cycling.
    const requeueJob = async (cur: Job, payload?: unknown) => {
      if (cur.requeues >= MAX_REQUEUES) {
        await tx.update(jobs).set({ state: "failed", error: FAIL_REASON, ...(payload ? { payload } : {}) }).where(eq(jobs.id, cur.id));
        if (cur.kind === "placement") {
          await tx
            .update(botVersions)
            .set({ state: "failed", failReason: FAIL_REASON })
            .where(and(eq(botVersions.id, (cur.payload as { versionId: string }).versionId), inArray(botVersions.state, ["queued", "placing"])));
        }
        return;
      }
      await tx
        .update(jobs)
        .set({
          state: "queued",
          claimedAt: null,
          runId: null,
          attempts: sql`greatest(${jobs.attempts} - 1, 0)`,
          requeues: sql`${jobs.requeues} + 1`,
          ...(payload ? { payload } : {}),
        })
        .where(eq(jobs.id, cur.id));
    };

    // The harness failed on one of the job's items: the claim counts as an attempt (taken at claim time).
    const chargeJob = async (cur: Job, errors: string[], payload?: unknown) => {
      console.error(`job ${cur.id}: harness error on attempt ${cur.attempts}: ${errors.join("; ")}`);
      if (cur.attempts >= MAX_ATTEMPTS) {
        await tx.update(jobs).set({ state: "failed", error: FAIL_REASON, claimedAt: null, ...(payload ? { payload } : {}) }).where(eq(jobs.id, cur.id));
        if (cur.kind === "placement") {
          await tx
            .update(botVersions)
            .set({ state: "failed", failReason: FAIL_REASON })
            .where(and(eq(botVersions.id, (cur.payload as { versionId: string }).versionId), inArray(botVersions.state, ["queued", "placing"])));
        }
        return;
      }
      await tx
        .update(jobs)
        .set({ state: "queued", claimedAt: null, runId: null, ...(payload ? { payload } : {}) })
        .where(eq(jobs.id, cur.id));
    };
    const errorOf = (r: CheckResult | SeriesResult) => `${r.id}: ${r.error ?? "unknown error"}`;

    for (const job of runJobs) {
      const [cur] = await tx.select().from(jobs).where(eq(jobs.id, job.id)).for("update");
      if (!cur || cur.state !== "claimed" || cur.runId !== run.runId) continue;
      const items = run.items.filter((i) => i.jobId === job.id);
      const resultOf = (id: string) => {
        const r = byId.get(id);
        if (!r) throw new Error(`results.json is missing item ${id}`);
        return r;
      };

      if (job.kind === "placement") {
        const payload = { ...(cur.payload as Record<string, unknown>) };
        const versionId = payload.versionId as string;
        const check = items.find((i): i is PlannedCheck => i.kind === "check");
        if (check) {
          const r = resultOf(check.id) as CheckResult;
          // Not checked: its series are discarded unrated (as after a failed check) and replayed later.
          if (r.status === "error") {
            await chargeJob(cur, [errorOf(r)], payload);
            continue;
          }
          if (r.status === "skipped") {
            await requeueJob(cur, payload);
            continue;
          }
          const checkReport = { ok: r.ok, problems: r.problems, report: r.report ?? null };
          if (!r.ok) {
            // The series in the same job are discarded unrated: the bot never passed its check.
            await tx
              .update(botVersions)
              .set({ state: "failed", checkReport, failReason: CHECK_FAIL_REASON })
              .where(eq(botVersions.id, versionId));
            await finishJob(job.id);
            continue;
          }
          await tx.update(botVersions).set({ checkReport }).where(eq(botVersions.id, versionId));
          payload.checkOk = true;
        }
        let skipped = 0;
        const errors: string[] = [];
        for (const item of items) {
          if (item.kind !== "series") continue;
          const r = resultOf(item.id) as SeriesResult;
          if (r.status === "done") await recordSeries(job, item, r);
          else if (r.status === "error") errors.push(errorOf(r));
          else skipped++;
        }
        if (errors.length) {
          await chargeJob(cur, errors, payload);
        } else if (skipped) {
          await requeueJob(cur, payload);
        } else {
          await finishJob(job.id, payload);
          await activate(tx as unknown as Db, versionId);
        }
      } else {
        let skipped = 0;
        const errors: string[] = [];
        for (const item of items) {
          if (item.kind !== "series") continue;
          const r = resultOf(item.id) as SeriesResult;
          if (r.status === "done") await recordSeries(job, item, r);
          else if (r.status === "error") errors.push(errorOf(r));
          else skipped++;
        }
        if (errors.length) await chargeJob(cur, errors);
        else if (skipped) await requeueJob(cur);
        else await finishJob(job.id);
      }
    }
  });
  return { uploads };
}

/**
 * Placement complete: the version takes the bot's ladder slot and the previous active version is
 * retired. If a newer version of the same bot is already active (an older placement finishing
 * late), this one is retired instead so the newest submission keeps the slot.
 */
async function activate(tx: Db, versionId: string): Promise<void> {
  const [v] = await tx.select().from(botVersions).where(eq(botVersions.id, versionId)).for("update");
  if (!v || v.state !== "placing") return;
  await tx.select({ id: bots.id }).from(bots).where(eq(bots.id, v.botId)).for("update");
  const newer = await tx
    .select({ id: botVersions.id })
    .from(botVersions)
    .where(and(eq(botVersions.botId, v.botId), eq(botVersions.state, "active"), gt(botVersions.number, v.number)));
  if (newer.length) {
    await tx.update(botVersions).set({ state: "retired" }).where(eq(botVersions.id, versionId));
    return;
  }
  await tx
    .update(botVersions)
    .set({ state: "retired" })
    .where(and(eq(botVersions.botId, v.botId), eq(botVersions.state, "active"), ne(botVersions.id, versionId)));
  await tx.update(botVersions).set({ state: "active" }).where(eq(botVersions.id, versionId));
  await tx.update(bots).set({ activeVersionId: versionId }).where(eq(bots.id, v.botId));
}
