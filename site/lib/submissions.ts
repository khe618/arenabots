import { randomUUID } from "node:crypto";
import { and, desc, eq, gte, inArray, lt, or, sql } from "drizzle-orm";
import type { Db } from "@/lib/db";
import { bots, botVersions, jobs, matches } from "@/lib/db/schema";
import type { BlobStore } from "@/lib/blob";
import { envs } from "@/lib/envs";
import { userFromBearer } from "@/lib/tokens";
import { enqueuePlacement } from "@/lib/queue";
import { budgetNotice } from "@/lib/budget";

export const MAX_ZIP_BYTES = 20 * 1024 * 1024;
export const RATE_LIMIT = 5;
export const RATE_WINDOW_MS = 24 * 3600 * 1000;
/** jobs.error of a placement closed because a newer version of the bot was finalized. */
export const SUPERSEDED = "superseded by a newer version";
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const json = (body: unknown, status = 200, headers?: Record<string, string>) =>
  Response.json(body, { status, headers });
const unauthorized = () => json({ error: "unauthorized" }, 401);
const notFound = () => json({ error: "not found" }, 404);
const bad = (error: string) => json({ error }, 400);

export async function handleCreateSubmission(db: Db, blob: BlobStore, req: Request, now = new Date()) {
  const user = await userFromBearer(db, req);
  if (!user) return unauthorized();
  const body = await req.json().catch(() => null);
  if (!body || typeof body !== "object") return bad("invalid JSON body");
  const { env, name, size, sha256 } = body as Record<string, unknown>;
  if (typeof env !== "string" || !envs().some((e) => e.name === env)) return bad("unknown environment");
  if (typeof size !== "number" || !Number.isInteger(size) || size <= 0) return bad("size must be a positive integer");
  if (size > MAX_ZIP_BYTES) return bad(`zip too large (max ${MAX_ZIP_BYTES} bytes)`);
  if (typeof sha256 !== "string" || !/^[0-9a-f]{64}$/i.test(sha256)) return bad("sha256 must be 64 hex characters");
  let botName = user.login;
  if (name !== undefined) {
    if (typeof name !== "string" || !name.trim() || name.trim().length > 40) return bad("name must be 1-40 characters");
    botName = name.trim();
  }

  const since = new Date(now.getTime() - RATE_WINDOW_MS);

  try {
    return await db.transaction(async (tx) => {
      const [bot] = await tx
        .insert(bots)
        .values({ userId: user.id, env, name: botName })
        .onConflictDoUpdate({
          target: [bots.userId, bots.env],
          targetWhere: sql`${bots.isHouse} = false`, // matches the partial unique index
          set: name !== undefined ? { name: botName } : { userId: sql`excluded.user_id` },
        })
        .returning();
      // Count after the upsert: it row-locks this user's bot for the env, so concurrent
      // submissions serialize here and each sees the versions committed before it.
      const recent = await tx
        .select({ createdAt: botVersions.createdAt })
        .from(botVersions)
        .where(and(eq(botVersions.botId, bot.id), gte(botVersions.createdAt, since)))
        .orderBy(botVersions.createdAt);
      if (recent.length >= RATE_LIMIT) {
        const oldestOfFive = recent[recent.length - RATE_LIMIT].createdAt;
        const retryAfter = Math.max(1, Math.ceil((oldestOfFive.getTime() + RATE_WINDOW_MS - now.getTime()) / 1000));
        throw new RateLimited(retryAfter); // rolls back the upsert (no rename on a refused submission)
      }
      const versionId = randomUUID();
      const pathname = `bots/${versionId}.zip`;
      const [version] = await tx
        .insert(botVersions)
        .values({
          id: versionId,
          botId: bot.id,
          number: sql`coalesce((select max(number) from bot_versions where bot_id = ${bot.id}), 0) + 1`,
          blobPath: pathname,
          size,
          sha256: sha256.toLowerCase(),
          state: "uploaded",
        })
        .returning();
      // Inside the transaction: if token issuance throws, nothing is committed.
      const grant = await blob.issueUploadToken(pathname, size);
      return json({ versionId: version.id, number: version.number, pathname, ...grant });
    });
  } catch (e) {
    if (e instanceof RateLimited) {
      return json({ error: "rate limit: 5 submissions per 24 hours", retryAfter: e.retryAfter }, 429, {
        "retry-after": String(e.retryAfter),
      });
    }
    if (isUniqueViolation(e)) return json({ error: "another submission is in progress; retry" }, 409);
    throw e;
  }
}

class RateLimited extends Error {
  constructor(readonly retryAfter: number) {
    super("rate limited");
  }
}

export function isUniqueViolation(e: unknown): boolean {
  for (let x = e as { code?: string; cause?: unknown } | undefined, i = 0; x && i < 4; x = x.cause as typeof x, i++) {
    if (x.code === "23505") return true;
  }
  return false;
}

export async function handleFinalize(db: Db, blob: BlobStore, req: Request, versionId: string, now = new Date()) {
  const user = await userFromBearer(db, req);
  if (!user) return unauthorized();
  if (!UUID_RE.test(versionId)) return notFound();
  const [v] = await db
    .select({ v: botVersions })
    .from(botVersions)
    .innerJoin(bots, eq(bots.id, botVersions.botId))
    .where(and(eq(botVersions.id, versionId), eq(bots.userId, user.id)));
  if (!v || v.v.state !== "uploaded") return notFound();
  const head = await blob.head(v.v.blobPath ?? `bots/${versionId}.zip`);
  if (!head) return bad("upload not found; upload the zip before finalizing");
  if (head.size !== v.v.size) return bad(`uploaded size ${head.size} does not match declared size ${v.v.size}`);
  // Claim the version and enqueue its placement atomically: never a queued version without a job.
  // Older versions of the same bot still waiting in the queue are superseded: retired, their
  // placement jobs closed unplayed. One already placing finishes (activate() keeps the newest).
  const claimed = await db.transaction(async (tx) => {
    const rows = await tx
      .update(botVersions)
      .set({ state: "queued" })
      .where(and(eq(botVersions.id, versionId), eq(botVersions.state, "uploaded")))
      .returning({ id: botVersions.id });
    if (!rows.length) return false;
    const superseded = await tx
      .update(botVersions)
      .set({ state: "retired" })
      .where(and(eq(botVersions.botId, v.v.botId), eq(botVersions.state, "queued"), lt(botVersions.number, v.v.number)))
      .returning({ id: botVersions.id });
    if (superseded.length) {
      await tx
        .update(jobs)
        .set({ state: "done", error: SUPERSEDED })
        .where(
          and(
            eq(jobs.kind, "placement"),
            eq(jobs.state, "queued"),
            inArray(sql`(${jobs.payload}->>'versionId')::uuid`, superseded.map((r) => r.id)),
          ),
        );
    }
    await enqueuePlacement(tx, versionId);
    return true;
  });
  if (!claimed) return notFound();
  return json({ state: "queued", notice: await budgetNotice(db, now) });
}

export async function handleMyBots(db: Db, req: Request, now = new Date()) {
  const user = await userFromBearer(db, req);
  if (!user) return unauthorized();
  const url = new URL(req.url);
  const envFilter = url.searchParams.get("env");
  if (envFilter !== null && !envs().some((e) => e.name === envFilter)) return bad("unknown environment");
  const myBots = await db
    .select()
    .from(bots)
    .where(envFilter ? and(eq(bots.userId, user.id), eq(bots.env, envFilter)) : eq(bots.userId, user.id))
    .orderBy(bots.env);
  const out = [];
  for (const bot of myBots) {
    const versions = await db.select().from(botVersions).where(eq(botVersions.botId, bot.id)).orderBy(desc(botVersions.number));
    const ids = versions.map((x) => x.id);
    const recent = ids.length
      ? await db
          .select()
          .from(matches)
          .where(or(inArray(matches.versionA, ids), inArray(matches.versionB, ids)))
          .orderBy(desc(matches.playedAt))
          .limit(10)
      : [];
    const mine = new Set(ids);
    const oppIds = recent.map((m) => (mine.has(m.versionA) ? m.versionB : m.versionA));
    const oppNames = new Map<string, string>();
    if (oppIds.length) {
      const rows = await db
        .select({ id: botVersions.id, name: bots.name })
        .from(botVersions)
        .innerJoin(bots, eq(bots.id, botVersions.botId))
        .where(inArray(botVersions.id, oppIds));
      for (const r of rows) oppNames.set(r.id, r.name);
    }
    out.push({
      env: bot.env,
      name: bot.name,
      versions: versions.map((x) => ({
        number: x.number,
        state: x.state,
        rating: { mu: x.mu, sigma: x.sigma, ordinal: x.mu - 3 * x.sigma },
        games: x.games,
        wdl: { wins: x.wins, draws: x.draws, losses: x.losses },
        failReason: x.failReason,
        checkReport: x.checkReport,
      })),
      recentMatches: recent.map((m, i) => {
        const isA = mine.has(m.versionA);
        // winner: 0 = versionA, 1 = versionB, null = draw
        const result = m.winner == null ? "draw" : (m.winner === 0) === isA ? "win" : "loss";
        return { id: m.id, opponent: oppNames.get(oppIds[i]) ?? "unknown", result, url: `${url.origin}/match/${m.id}` };
      }),
    });
  }
  return json({ bots: out, notice: await budgetNotice(db, now) });
}
