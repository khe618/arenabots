/**
 * Queues a one-off showcase batch: background series between an environment's house bots, so a new
 * site has replays to watch before anyone submits. Background matchmaking never pairs two house
 * bots (that would spend the sandbox budget forever on bots that never change); this is the
 * explicit exception, run by hand. Results are rated like any background series. Refuses while an
 * earlier showcase batch is still queued or running.
 *
 *   DATABASE_URL=... npx tsx scripts/showcase.ts [series=5] [env=first in envs.json]
 *
 * Each series is 2 matches. The jobs play on the next runner pass (a submission, the heartbeat, or
 * the daily cron); they share the background budget line.
 */
import { and, eq, inArray, sql } from "drizzle-orm";
import type { Db } from "@/lib/db";
import { bots, botVersions, jobs } from "@/lib/db/schema";
import { envs } from "@/lib/envs";

export const MAX_SHOWCASE_SERIES = 20;

export async function enqueueShowcase(db: Db, env: string, count: number): Promise<number> {
  if (!Number.isInteger(count) || count < 1 || count > MAX_SHOWCASE_SERIES) {
    throw new Error(`series count must be 1-${MAX_SHOWCASE_SERIES}, got ${count}`);
  }
  const pending = await db
    .select({ id: jobs.id })
    .from(jobs)
    .where(and(inArray(jobs.state, ["queued", "claimed"]), sql`${jobs.payload}->>'showcase' = 'true'`));
  if (pending.length) throw new Error(`${pending.length} showcase job(s) are still queued or running`);
  const house = await db
    .select({ versionId: botVersions.id })
    .from(bots)
    .innerJoin(botVersions, eq(botVersions.botId, bots.id))
    .where(and(eq(bots.env, env), eq(bots.isHouse, true), eq(botVersions.state, "active")))
    .orderBy(bots.name);
  if (house.length < 2) throw new Error(`${env} has ${house.length} active house bot(s); need 2 (run db:seed)`);
  const pairs: [string, string][] = [];
  for (let i = 0; i < house.length; i++) for (let j = i + 1; j < house.length; j++) pairs.push([house[i].versionId, house[j].versionId]);
  const rows = Array.from({ length: count }, (_, k) => {
    const [a, b] = pairs[k % pairs.length];
    return {
      kind: "background" as const,
      priority: 1,
      env,
      payload: { versionA: a, versionB: b, showcase: true },
      state: "queued" as const,
    };
  });
  await db.insert(jobs).values(rows);
  return rows.length;
}

const invoked = (process.argv[1] ?? "").replace(/\\/g, "/").endsWith("scripts/showcase.ts");
if (invoked) {
  (async () => {
    const count = Number(process.argv[2] ?? 5);
    const env = process.argv[3] ?? envs()[0].name;
    const { getDb } = await import("@/lib/db");
    const n = await enqueueShowcase(await getDb(), env, count);
    console.log(`queued ${n} showcase series (${n * 2} matches) in ${env}; they play on the next runner pass`);
    process.exit(0);
  })().catch((e) => {
    console.error(e instanceof Error ? e.message : e);
    process.exit(1);
  });
}
