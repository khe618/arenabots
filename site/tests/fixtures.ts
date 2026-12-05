import { makeTestDb } from "@/lib/db/test-db";
import { bots, botVersions, matches, series, users } from "@/lib/db/schema";
import type { Db } from "@/lib/db";

export const ENV = "e1";

export async function freshDb(): Promise<Db> {
  return (await makeTestDb()) as unknown as Db;
}

let nextGithubId = 1000;

/** A user + bot in `env` with one version in the given state. */
export async function addBot(
  db: Db,
  opts: { name: string; mu?: number; sigma?: number; state?: "uploaded" | "queued" | "placing" | "active" | "failed" | "retired"; env?: string; isHouse?: boolean },
) {
  const [u] = await db.insert(users).values({ githubId: nextGithubId++, login: opts.name }).returning();
  const [b] = await db
    .insert(bots)
    .values({ userId: u.id, env: opts.env ?? ENV, name: opts.name, isHouse: opts.isHouse ?? false })
    .returning();
  const v = await addVersion(db, b.id, 1, opts);
  return { user: u, bot: b, version: v };
}

export async function addVersion(
  db: Db,
  botId: string,
  number: number,
  opts: { mu?: number; sigma?: number; state?: "uploaded" | "queued" | "placing" | "active" | "failed" | "retired" } = {},
) {
  const [v] = await db
    .insert(botVersions)
    .values({ botId, number, mu: opts.mu ?? 25, sigma: opts.sigma ?? 25 / 3, state: opts.state ?? "active" })
    .returning();
  return v;
}

/** Records one played match between two versions at `playedAt`. */
export async function addMatch(db: Db, a: string, b: string, playedAt: Date, env = ENV) {
  const [s] = await db
    .insert(series)
    .values({ env, envVersion: "1", kind: "background", versionA: a, versionB: b })
    .returning();
  await db.insert(matches).values({ seriesId: s.id, k: 0, versionA: a, versionB: b, seed: 1, winner: 0, envVersion: "1", playedAt });
}

/** Deterministic PRNG (mulberry32). */
export function seededRng(seed: number) {
  let t = seed >>> 0;
  return () => {
    t = (t + 0x6d2b79f5) >>> 0;
    let r = Math.imul(t ^ (t >>> 15), 1 | t);
    r = (r + Math.imul(r ^ (r >>> 7), 61 | r)) ^ r;
    return ((r ^ (r >>> 14)) >>> 0) / 4294967296;
  };
}
