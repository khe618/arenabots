import { createHash, randomInt, randomUUID } from "node:crypto";
import { and, eq, inArray, sql } from "drizzle-orm";
import type { Db } from "@/lib/db";
import { bots, botVersions, jobs, runs, series, users } from "@/lib/db/schema";
import type { BlobStore } from "@/lib/blob";
import { canRun, markSpent, reserve, trueUp } from "@/lib/budget";
import { envs, getEnv } from "@/lib/envs";
import { backgroundPairs, placementOpponents } from "@/lib/matchmaking";
import { BACKGROUND_MATCHES, claimJobs, enqueueBackground, FAIL_REASON, MAX_ATTEMPTS, startRun, type Job, type JobKind } from "@/lib/queue";
import { cpuOf, driverTimeoutMs, QuotaError, SANDBOX_VCPUS, StaleSnapshotError, type Driver } from "./driver";
import { haltRunner, runnerHalted } from "./halt";
import { recordResults, type PlannedItem, type PlannedSeries, type RunPlan } from "./record";

/** Seconds of play per run; the harness stops starting series after this. */
export const TIME_BOX_S = 180;
/** No driver call starts with less than this much of the run's play box left. */
export const MIN_BOX_S = 20;
export const PLACEMENT_SERIES = 5;
export const SEEDS_PER_SERIES = 2;
/** At most 20 background series per run, so a run claims at most 40 matches' worth of jobs. */
export const BACKGROUND_SERIES_PER_RUN = 20;
export const RUN_MAX_MATCHES = BACKGROUND_SERIES_PER_RUN * BACKGROUND_MATCHES;
/** Background pairs enqueued per env when the queue runs dry. */
export const BACKGROUND_REFILL = 20;

/**
 * CPU ms reserved for one driver call with a `timeBoxS` play box: the most it can use, every vCPU
 * busy until the driver's hard timeout. trueUp replaces it with the measured figure.
 */
export function reservationMs(timeBoxS: number): number {
  return driverTimeoutMs(timeBoxS) * SANDBOX_VCPUS;
}

/** failReason of a version whose stored zip no longer matches the sha256 it was submitted with. */
export const CORRUPT_REASON = "upload corrupted; resubmit";

export type RunOnceResult = { ran: boolean; more: boolean; error?: string };

const newSeed = () => randomInt(0, 2 ** 31 - 1);

async function queuedCount(db: Db, kinds: JobKind[]): Promise<number> {
  if (!kinds.length) return 0;
  const [{ n }] = await db
    .select({ n: sql<number>`count(*)::int` })
    .from(jobs)
    .where(and(eq(jobs.state, "queued"), inArray(jobs.kind, kinds)));
  return n;
}

async function refillBackground(db: Db, now: Date): Promise<void> {
  for (const e of envs()) {
    for (const pair of await backgroundPairs(db, e.name, BACKGROUND_REFILL, now)) await enqueueBackground(db, e.name, pair);
  }
}

type VersionInfo = { id: string; number: number; blobPath: string | null; sha256: string | null; state: string; isHouse: boolean; houseRef: string | null; botName: string; login: string };

async function versionInfo(db: Db, ids: string[]): Promise<Map<string, VersionInfo>> {
  if (!ids.length) return new Map();
  const rows = await db
    .select({
      id: botVersions.id,
      number: botVersions.number,
      blobPath: botVersions.blobPath,
      sha256: botVersions.sha256,
      state: botVersions.state,
      isHouse: bots.isHouse,
      houseRef: bots.houseRef,
      botName: bots.name,
      login: users.login,
    })
    .from(botVersions)
    .innerJoin(bots, eq(bots.id, botVersions.botId))
    .innerJoin(users, eq(users.id, bots.userId))
    .where(inArray(botVersions.id, ids));
  return new Map(rows.map((r) => [r.id, r]));
}

const ref = (v: VersionInfo) => (v.isHouse ? (v.houseRef ?? `house:${v.botName}`) : `bots/${v.id}.zip`);
const displayName = (v: VersionInfo) => (v.isHouse ? ref(v) : `${v.login}/${v.botName} v${v.number}`);

async function readAll(stream: ReadableStream<Uint8Array>): Promise<Uint8Array> {
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

/**
 * Turns one env's claimed jobs into a harness job. Jobs that can no longer be played (version gone
 * from the queue, stale background pair) are closed here. Placement versions move to `placing`.
 */
async function buildPlan(db: Db, blob: BlobStore, runId: string, env: string, envJobs: Job[], timeBoxS: number) {
  const info = getEnv(env);
  const items: PlannedItem[] = [];
  const playable: Job[] = [];
  const seriesItem = (job: Job, a: string, b: string): PlannedSeries => ({
    id: randomUUID(),
    kind: "series",
    jobId: job.id,
    seriesKind: job.kind,
    versionA: a,
    versionB: b,
    seeds: Array.from({ length: SEEDS_PER_SERIES }, newSeed),
    matchIds: Array.from({ length: SEEDS_PER_SERIES }, () => randomUUID()),
  });
  const close = (job: Job, error: string) => db.update(jobs).set({ state: "done", error }).where(eq(jobs.id, job.id));

  for (const job of envJobs) {
    const payload = job.payload as Record<string, unknown>;
    if (job.kind === "placement") {
      const versionId = payload.versionId as string;
      const [moved] = await db
        .update(botVersions)
        .set({ state: "placing" })
        .where(and(eq(botVersions.id, versionId), inArray(botVersions.state, ["queued", "placing"])))
        .returning({ id: botVersions.id });
      if (!moved) {
        await close(job, "version is no longer awaiting placement");
        continue;
      }
      playable.push(job);
      if (!payload.checkOk) items.push({ id: randomUUID(), kind: "check", jobId: job.id, versionId });
      // A requeued placement only plays the series it has not recorded yet.
      const [{ n }] = await db.select({ n: sql<number>`count(*)::int` }).from(series).where(eq(series.jobId, job.id));
      const need = Math.max(0, PLACEMENT_SERIES - n);
      const opponents = need ? await placementOpponents(db, versionId, need) : [];
      for (const opp of opponents) items.push(seriesItem(job, versionId, opp));
    } else {
      const a = payload.versionA as string;
      const b = payload.versionB as string;
      const vs = await versionInfo(db, [a, b]);
      if (vs.get(a)?.state !== "active" || vs.get(b)?.state !== "active") {
        await close(job, "pair is no longer active");
        continue;
      }
      playable.push(job);
      items.push(seriesItem(job, a, b));
    }
  }

  const ids = new Set<string>();
  for (const it of items) {
    if (it.kind === "check") ids.add(it.versionId);
    else {
      ids.add(it.versionA);
      ids.add(it.versionB);
    }
  }
  const vinfo = await versionInfo(db, [...ids]);
  const files = new Map<string, Uint8Array>();
  const corrupt = new Set<string>();
  for (const v of vinfo.values()) {
    if (v.isHouse) continue;
    if (!v.blobPath) throw new Error(`version ${v.id} has no blob`);
    const stream = await blob.get(v.blobPath);
    if (!stream) throw new Error(`blob missing for version ${v.id}`);
    const data = await readAll(stream);
    if (v.sha256 && createHash("sha256").update(data).digest("hex") !== v.sha256.toLowerCase()) corrupt.add(v.id);
    else files.set(`bots/${v.id}.zip`, data);
  }
  if (corrupt.size) {
    // The stored zip is not what was submitted: the version fails and nothing it is in is played.
    await db.update(botVersions).set({ state: "failed", failReason: CORRUPT_REASON }).where(inArray(botVersions.id, [...corrupt]));
    const involves = (it: PlannedItem) => (it.kind === "check" ? corrupt.has(it.versionId) : corrupt.has(it.versionA) || corrupt.has(it.versionB));
    for (const job of [...playable]) {
      const own = items.filter((it) => it.jobId === job.id);
      const placed = job.kind === "placement" ? ((job.payload as Record<string, unknown>).versionId as string) : null;
      if (!own.some(involves) && !(placed && corrupt.has(placed))) continue;
      for (const it of own) items.splice(items.indexOf(it), 1);
      playable.splice(playable.indexOf(job), 1);
      // A placement that only drew a corrupt opponent goes back (uncharged) for fresh opponents.
      if (placed && !corrupt.has(placed)) await releaseUnplayed(db, runId, [job]);
      else await close(job, CORRUPT_REASON);
    }
  }
  const v = (id: string) => vinfo.get(id)!;
  const job = {
    env,
    env_version: info.version,
    time_box_s: timeBoxS,
    items: items.map((it) =>
      it.kind === "check"
        ? { id: it.id, kind: "check", bot: ref(v(it.versionId)) }
        : { id: it.id, kind: "series", bots: [ref(v(it.versionA)), ref(v(it.versionB))], names: [displayName(v(it.versionA)), displayName(v(it.versionB))], seeds: it.seeds },
    ),
  };
  files.set("job.json", new TextEncoder().encode(JSON.stringify(job)));
  const plan: RunPlan = { runId, env, envVersion: info.version, replaySchema: info.replay_schema, items };
  return { plan, files, playable };
}

/** Returns jobs claimed for an env this run had no time left to play: no attempt is charged. */
async function releaseUnplayed(db: Db, runId: string, envJobs: Job[]): Promise<void> {
  if (!envJobs.length) return;
  await db
    .update(jobs)
    .set({ state: "queued", claimedAt: null, runId: null, attempts: sql`greatest(${jobs.attempts} - 1, 0)` })
    .where(and(eq(jobs.runId, runId), eq(jobs.state, "claimed"), inArray(jobs.id, envJobs.map((j) => j.id))));
}

/** Releases this run's still-claimed jobs: back to the queue, or failed once out of attempts. */
async function releaseJobs(db: Db, runId: string): Promise<void> {
  await db.execute(sql`
    with failed as (
      update jobs set state = 'failed', error = ${FAIL_REASON}, claimed_at = null
      where run_id = ${runId} and state = 'claimed' and attempts >= ${MAX_ATTEMPTS}::int
      returning kind, payload
    )
    update bot_versions set state = 'failed', fail_reason = ${FAIL_REASON}
    where id in (select (payload->>'versionId')::uuid from failed where kind = 'placement')
      and state in ('queued', 'placing')`);
  await db
    .update(jobs)
    .set({ state: "queued", claimedAt: null, runId: null })
    .where(and(eq(jobs.runId, runId), eq(jobs.state, "claimed")));
}

/** This run's jobs still in state `claimed`. */
async function claimedBy(db: Db, runId: string): Promise<Job[]> {
  return db.select().from(jobs).where(and(eq(jobs.runId, runId), eq(jobs.state, "claimed")));
}

/** Uploads replays of recorded matches in parallel; a failed upload is logged (the match page shows no replay). */
async function uploadReplays(blob: BlobStore, uploads: { to: string; data: Uint8Array }[]): Promise<void> {
  const settled = await Promise.allSettled(uploads.map((u) => blob.put(u.to, u.data)));
  settled.forEach((r, i) => {
    if (r.status === "rejected") console.error(`replay upload failed for ${uploads[i].to}:`, r.reason);
  });
}

/**
 * One runner pass: start a run, claim jobs within budget, play them through `driver` (one call per
 * env), record results, upload replays, true up the budget. `more` is true when queued work the
 * budget allows remains (the caller chains another kick). Independent of Next.js.
 */
export async function runOnce(
  db: Db,
  blob: BlobStore,
  driver: Driver,
  now: Date = new Date(),
  {
    clock = Date.now,
    snapshotId,
  }: {
    clock?: () => number;
    /** The sandbox driver's RUNNER_SNAPSHOT_ID: a refused (stale) snapshot halts the runner until it changes. */
    snapshotId?: string;
  } = {},
): Promise<RunOnceResult> {
  const t0 = clock();
  if (await runnerHalted(db, snapshotId)) return { ran: false, more: false };
  const kinds: JobKind[] = [];
  if (await canRun(db, "placement", now)) kinds.push("placement");
  if (await canRun(db, "background", now)) kinds.push("background");
  if (!kinds.length) return { ran: false, more: false };
  if (kinds.includes("background") && (await queuedCount(db, ["placement", "background"])) === 0) {
    await refillBackground(db, now);
  }

  const started = await startRun(db);
  if (!started) return { ran: false, more: false }; // three runs in flight; they chain their own kicks
  const { runId } = started;
  let cpuMs = 0;
  let reserved = false;
  let sandboxId: string | null = null;
  const pendingUploads: { to: string; data: Uint8Array }[] = [];
  let failure: RunOnceResult | null = null;
  let inDriver = false;
  try {
    const claimed = await claimJobs(db, runId, { maxMatches: RUN_MAX_MATCHES, kinds: kinds.length === 2 ? undefined : kinds });
    if (!claimed.length) {
      await db.update(runs).set({ state: "done", finishedAt: sql`now()`, actualCpuMs: 0 }).where(eq(runs.id, runId));
      return { ran: false, more: false };
    }
    const byEnv = new Map<string, Job[]>();
    for (const j of claimed) byEnv.set(j.env, [...(byEnv.get(j.env) ?? []), j]);

    for (const [env, envJobs] of byEnv) {
      // The play box is per run: later env calls get what is left, and none starts below MIN_BOX_S.
      const boxS = TIME_BOX_S - (clock() - t0) / 1000;
      if (boxS < MIN_BOX_S) {
        await releaseUnplayed(db, runId, envJobs);
        continue;
      }
      const box = Math.floor(boxS);
      const { plan, files, playable } = await buildPlan(db, blob, runId, env, envJobs, box);
      if (!playable.length) continue;
      let results: unknown = { items: [] };
      let replays = new Map<string, Uint8Array>();
      if (plan.items.length) {
        await reserve(db, runId, reservationMs(box));
        reserved = true;
        inDriver = true;
        const out = await driver.run(files, box);
        inDriver = false;
        cpuMs += out.cpuMs;
        sandboxId ??= out.sandboxId;
        results = out.results;
        replays = out.replays;
      }
      const { uploads } = await recordResults(db, plan, playable, results, new Set(replays.keys()));
      for (const u of uploads) pendingUploads.push({ to: u.to, data: replays.get(u.from)! });
    }
    // The run is finished (and its budget trued up) before the replay uploads, which may be slow.
    if (reserved) await trueUp(db, runId, cpuMs);
    await db
      .update(runs)
      .set({ state: "done", finishedAt: sql`now()`, sandboxId, ...(reserved ? {} : { actualCpuMs: 0 }) })
      .where(eq(runs.id, runId));
  } catch (e) {
    const stale = e instanceof StaleSnapshotError;
    if (e instanceof QuotaError) await markSpent(db, now);
    // True up to what the run used when that is known: the finished driver calls plus the CPU the
    // failed call reports (0 when no sandbox was created). Otherwise the reservation is kept.
    const failedCpu = inDriver ? cpuOf(e) : 0;
    if (reserved && failedCpu !== undefined) await trueUp(db, runId, cpuMs + failedCpu);
    await db.update(runs).set({ state: "crashed", finishedAt: sql`now()`, sandboxId }).where(eq(runs.id, runId));
    if (stale) {
      // Not the jobs' fault: they go back uncharged, and nothing chains until the snapshot is rebuilt.
      await releaseUnplayed(db, runId, await claimedBy(db, runId));
      if (snapshotId) await haltRunner(db, snapshotId, e instanceof Error ? e.message : String(e));
      console.error(`run ${runId}: the runner snapshot is stale — rebuild it (npx tsx scripts/build-runner-snapshot.ts) and update RUNNER_SNAPSHOT_ID:`, e);
    } else {
      await releaseJobs(db, runId);
      // Full detail (harness stderr) goes to the server log; callers get one short line.
      console.error(`run ${runId} crashed:`, e);
    }
    const msg = e instanceof Error ? e.message : String(e);
    failure = { ran: true, more: false, error: (stale ? "runner snapshot is stale: " : "") + msg.split("\n")[0].slice(0, 200) };
  }
  await uploadReplays(blob, pendingUploads);
  if (failure) return failure;
  // Re-read the budget: this run's usage may have crossed a line.
  const still: JobKind[] = [];
  if (await canRun(db, "placement", now)) still.push("placement");
  if (await canRun(db, "background", now)) still.push("background");
  return { ran: true, more: (await queuedCount(db, still)) > 0 };
}
