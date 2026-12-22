import { and, eq, gte, inArray } from "drizzle-orm";
import type { Db } from "@/lib/db";
import { bots, botVersions, matches } from "@/lib/db/schema";
import { DEFAULT_SIGMA, ordinal } from "@/lib/rating";

type Candidate = { id: string; botId: string; mu: number; sigma: number; isHouse: boolean };

const DAY_MS = 24 * 3600 * 1000;

async function activeVersions(db: Db, env: string): Promise<Candidate[]> {
  return db
    .select({ id: botVersions.id, botId: botVersions.botId, mu: botVersions.mu, sigma: botVersions.sigma, isHouse: bots.isHouse })
    .from(botVersions)
    .innerJoin(bots, eq(bots.id, botVersions.botId))
    .where(and(eq(bots.env, env), eq(botVersions.state, "active")))
    .orderBy(botVersions.id);
}

/**
 * Opponents for a placement: active versions in the same env (excluding every version of the
 * same bot), nearest by mu first; distinct while possible, then cycling. Empty only when no
 * other active version exists.
 */
export async function placementOpponents(db: Db, versionId: string, n = 5): Promise<string[]> {
  const [me] = await db
    .select({ botId: botVersions.botId, mu: botVersions.mu, env: bots.env })
    .from(botVersions)
    .innerJoin(bots, eq(bots.id, botVersions.botId))
    .where(eq(botVersions.id, versionId));
  if (!me) throw new Error(`unknown version ${versionId}`);
  const others = (await activeVersions(db, me.env))
    .filter((c) => c.botId !== me.botId)
    .sort((x, y) => Math.abs(x.mu - me.mu) - Math.abs(y.mu - me.mu) || (x.id < y.id ? -1 : 1));
  if (!others.length) return [];
  return Array.from({ length: n }, (_, i) => others[i % others.length].id);
}

/**
 * Background pairs among active versions of `env`.
 * A is drawn with weight 1/(1 + rankIndex/10) + sigma/(25/3) (rankIndex in ordinal order, 0 = top).
 * B is the nearest by mu within 2*max(sigmaA, sigmaB) that A has not played in the last 24 h,
 * else the nearest overall. Pairs already produced by this call are avoided while an in-window
 * alternative exists. Never pairs two versions of the same bot, nor two house bots.
 */
export async function backgroundPairs(
  db: Db,
  env: string,
  count: number,
  now: Date,
  rng: () => number = Math.random,
): Promise<[string, string][]> {
  const cands = (await activeVersions(db, env)).sort((x, y) => ordinal(y) - ordinal(x) || (x.id < y.id ? -1 : 1));
  if (cands.length < 2 || count <= 0 || cands.every((c) => c.isHouse)) return [];

  const since = new Date(now.getTime() - DAY_MS);
  const recentRows = await db
    .select({ a: matches.versionA, b: matches.versionB })
    .from(matches)
    .where(and(gte(matches.playedAt, since), inArray(matches.versionA, cands.map((c) => c.id))));
  const pairKey = (x: string, y: string) => (x < y ? `${x}|${y}` : `${y}|${x}`);
  const recent = new Set(recentRows.map((r) => pairKey(r.a, r.b)));

  const weights = cands.map((c, i) => 1 / (1 + i / 10) + c.sigma / DEFAULT_SIGMA);
  const total = weights.reduce((s, w) => s + w, 0);
  const pickA = () => {
    let r = rng() * total;
    for (let i = 0; i < cands.length; i++) {
      r -= weights[i];
      if (r < 0) return cands[i];
    }
    return cands[cands.length - 1];
  };

  const out: [string, string][] = [];
  const batch = new Set<string>();
  for (let k = 0; k < count; k++) {
    const a = pickA();
    const opps = cands
      .filter((c) => c.botId !== a.botId && !(a.isHouse && c.isHouse))
      .sort((x, y) => Math.abs(x.mu - a.mu) - Math.abs(y.mu - a.mu) || (x.id < y.id ? -1 : 1));
    if (!opps.length) continue; // every possible opponent is A's own bot (or A and all others are house bots)
    const inWindow = (c: Candidate) => Math.abs(c.mu - a.mu) <= 2 * Math.max(a.sigma, c.sigma);
    // Prefer a pair neither played in 24 h nor already produced by this call; then one not played
    // in 24 h; then the nearest overall.
    const b =
      opps.find((c) => inWindow(c) && !recent.has(pairKey(a.id, c.id)) && !batch.has(pairKey(a.id, c.id))) ??
      opps.find((c) => inWindow(c) && !recent.has(pairKey(a.id, c.id))) ??
      opps[0];
    batch.add(pairKey(a.id, b.id));
    out.push([a.id, b.id]);
  }
  return out;
}
