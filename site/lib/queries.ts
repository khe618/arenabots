import { and, asc, desc, eq, inArray, isNotNull, or, sql } from "drizzle-orm";
import type { Db } from "@/lib/db";
import { bots, botVersions, matches, ratingEvents, series, users } from "@/lib/db/schema";
import { envs } from "@/lib/envs";
import { ordinal } from "@/lib/rating";
import { UUID } from "@/lib/replays";

// Nothing here selects matches.seed: seeds never leave the server.

const TREND_EVENTS = 10;
const RECENT_MATCHES = 20;
const HISTORY_POINTS = 200;

export type LadderRow = {
  rank: number;
  botId: string;
  versionId: string;
  botName: string;
  owner: string;
  isHouse: boolean;
  rating: number;
  mu: number;
  sigma: number;
  games: number;
  wdl: string;
  trend: number;
};

export function viewerUrl(env: string, matchId: string): string {
  const info = envs().find((e) => e.name === env);
  const base = info?.viewer ?? `/viewer/${env}/index.html`;
  return `${base}?replay=/api/replays/${matchId}`;
}

/** Active versions in `env`, best first. `trend` = ordinal change across the last 10 rating events. */
export async function ladder(db: Db, env: string): Promise<LadderRow[]> {
  const rows = await db
    .select({
      botId: bots.id, versionId: botVersions.id, botName: bots.name, owner: users.login, isHouse: bots.isHouse,
      mu: botVersions.mu, sigma: botVersions.sigma, games: botVersions.games,
      wins: botVersions.wins, draws: botVersions.draws, losses: botVersions.losses,
    })
    .from(botVersions)
    .innerJoin(bots, eq(bots.id, botVersions.botId))
    .innerJoin(users, eq(users.id, bots.userId))
    .where(and(eq(bots.env, env), eq(botVersions.state, "active")));
  const trends = new Map<string, number>();
  if (rows.length) {
    const ids = rows.map((r) => r.versionId);
    const ev = await db.execute(sql`
      select version_id, mu_before, sigma_before, mu, sigma, rn from (
        select re.version_id, re.mu_before, re.sigma_before, re.mu, re.sigma,
               row_number() over (partition by re.version_id order by re.seq desc) as rn
        from rating_events re
        where re.version_id in (${sql.join(ids.map((i) => sql`${i}`), sql`, `)})
      ) t where rn <= ${TREND_EVENTS}`);
    const list = ((ev as unknown as { rows?: unknown[] }).rows ?? (ev as unknown as unknown[])) as {
      version_id: string; mu_before: number; sigma_before: number; mu: number; sigma: number; rn: number | string;
    }[];
    const newest = new Map<string, (typeof list)[number]>();
    const oldest = new Map<string, (typeof list)[number]>();
    for (const e of list) {
      const rn = Number(e.rn);
      if (rn === 1) newest.set(e.version_id, e);
      const o = oldest.get(e.version_id);
      if (!o || rn > Number(o.rn)) oldest.set(e.version_id, e);
    }
    for (const [id, n] of newest) {
      const o = oldest.get(id)!;
      trends.set(id, ordinal({ mu: n.mu, sigma: n.sigma }) - ordinal({ mu: o.mu_before, sigma: o.sigma_before }));
    }
  }
  return rows
    .map((r) => ({ ...r, rating: ordinal(r), trend: trends.get(r.versionId) ?? 0 }))
    .sort((a, b) => b.rating - a.rating)
    .map((r, i) => ({
      rank: i + 1, botId: r.botId, versionId: r.versionId, botName: r.botName, owner: r.owner, isHouse: r.isHouse,
      rating: r.rating, mu: r.mu, sigma: r.sigma, games: r.games, wdl: `${r.wins}-${r.draws}-${r.losses}`, trend: r.trend,
    }));
}

export type MatchSummary = {
  id: string;
  playedAt: Date;
  versionNumber: number;
  opponentBotId: string;
  opponentName: string;
  result: "win" | "loss" | "draw";
  replayAvailable: boolean;
};

async function recentMatchesFor(db: Db, versionIds: string[]): Promise<MatchSummary[]> {
  if (!versionIds.length) return [];
  const rows = await db
    .select({
      id: matches.id, playedAt: matches.playedAt, winner: matches.winner, replayPath: matches.replayPath,
      versionA: matches.versionA, versionB: matches.versionB,
    })
    .from(matches)
    .where(or(inArray(matches.versionA, versionIds), inArray(matches.versionB, versionIds)))
    .orderBy(desc(matches.playedAt), desc(matches.id))
    .limit(RECENT_MATCHES);
  if (!rows.length) return [];
  const all = [...new Set(rows.flatMap((r) => [r.versionA, r.versionB]))];
  const vs = await db
    .select({ id: botVersions.id, number: botVersions.number, botId: bots.id, botName: bots.name })
    .from(botVersions).innerJoin(bots, eq(bots.id, botVersions.botId))
    .where(inArray(botVersions.id, all));
  const byId = new Map(vs.map((v) => [v.id, v]));
  const mine = new Set(versionIds);
  return rows.map((r) => {
    const meIsA = mine.has(r.versionA);
    const me = byId.get(meIsA ? r.versionA : r.versionB)!;
    const opp = byId.get(meIsA ? r.versionB : r.versionA)!;
    const result = r.winner === null ? "draw" : (r.winner === 0) === meIsA ? "win" : "loss";
    return {
      id: r.id, playedAt: r.playedAt, versionNumber: me.number, opponentBotId: opp.botId,
      opponentName: opp.botName, result, replayAvailable: !!r.replayPath,
    };
  });
}

export type BotPage = {
  bot: { id: string; name: string; env: string; isHouse: boolean; owner: string };
  versions: {
    id: string; number: number; state: string; rating: number; mu: number; sigma: number;
    games: number; wins: number; draws: number; losses: number; createdAt: Date; failReason: string | null;
  }[];
  history: { at: Date; rating: number }[];
  recentMatches: MatchSummary[];
};

export async function botPage(db: Db, botId: string): Promise<BotPage | null> {
  if (!UUID.test(botId)) return null;
  const [b] = await db
    .select({ id: bots.id, name: bots.name, env: bots.env, isHouse: bots.isHouse, owner: users.login })
    .from(bots).innerJoin(users, eq(users.id, bots.userId)).where(eq(bots.id, botId));
  if (!b) return null;
  const vs = await db.select().from(botVersions).where(eq(botVersions.botId, botId)).orderBy(desc(botVersions.number));
  const ids = vs.map((v) => v.id);
  const events = ids.length
    ? await db
        // A run records many events in one transaction, so timestamps tie; seq is the insert order.
        .select({ at: ratingEvents.createdAt, mu: ratingEvents.mu, sigma: ratingEvents.sigma })
        .from(ratingEvents)
        .where(inArray(ratingEvents.versionId, ids))
        .orderBy(desc(ratingEvents.seq)).limit(HISTORY_POINTS)
    : [];
  return {
    bot: b,
    versions: vs.map((v) => ({
      id: v.id, number: v.number, state: v.state, rating: ordinal(v), mu: v.mu, sigma: v.sigma, games: v.games,
      wins: v.wins, draws: v.draws, losses: v.losses, createdAt: v.createdAt, failReason: v.state === "failed" ? v.failReason : null,
    })),
    history: events.reverse().map((e) => ({ at: e.at, rating: ordinal(e) })),
    recentMatches: await recentMatchesFor(db, ids),
  };
}

export type UserPage = {
  user: { login: string; avatarUrl: string | null };
  bots: { id: string; name: string; env: string; isHouse: boolean; rating: number | null; games: number }[];
};

export async function userPage(db: Db, login: string): Promise<UserPage | null> {
  // Logins are not unique (a renamed GitHub account's old login can be taken by another): prefer a
  // real account, then the one that signed in most recently.
  const [u] = await db.select().from(users).where(eq(users.login, login)).orderBy(asc(users.isSystem), desc(users.updatedAt)).limit(1);
  if (!u) return null;
  const rows = await db
    .select({ id: bots.id, name: bots.name, env: bots.env, isHouse: bots.isHouse, mu: botVersions.mu, sigma: botVersions.sigma, games: botVersions.games })
    .from(bots)
    .leftJoin(botVersions, and(eq(botVersions.botId, bots.id), eq(botVersions.state, "active")))
    .where(eq(bots.userId, u.id));
  return {
    user: { login: u.login, avatarUrl: u.avatarUrl },
    bots: rows.map((r) => ({
      id: r.id, name: r.name, env: r.env, isHouse: r.isHouse,
      rating: r.mu === null || r.sigma === null ? null : ordinal({ mu: r.mu, sigma: r.sigma }), games: r.games ?? 0,
    })),
  };
}

export type MatchPage = {
  id: string;
  env: string;
  kind: "placement" | "background";
  playedAt: Date;
  a: { botId: string; name: string; versionNumber: number };
  b: { botId: string; name: string; versionNumber: number };
  winner: 0 | 1 | null;
  reason: string | null;
  seriesScore: { a: number; b: number; draws: number; played: number };
  replayAvailable: boolean;
  viewerUrl: string;
};

export async function matchPage(db: Db, id: string): Promise<MatchPage | null> {
  if (!UUID.test(id)) return null;
  const [m] = await db
    .select({
      id: matches.id, seriesId: matches.seriesId, winner: matches.winner, reason: matches.reason, playedAt: matches.playedAt,
      versionA: matches.versionA, versionB: matches.versionB, replayPath: matches.replayPath,
      env: series.env, kind: series.kind,
    })
    .from(matches).innerJoin(series, eq(series.id, matches.seriesId)).where(eq(matches.id, id));
  if (!m) return null;
  const vs = await db
    .select({ id: botVersions.id, number: botVersions.number, botId: bots.id, name: bots.name })
    .from(botVersions).innerJoin(bots, eq(bots.id, botVersions.botId))
    .where(inArray(botVersions.id, [m.versionA, m.versionB]));
  const va = vs.find((v) => v.id === m.versionA)!;
  const vb = vs.find((v) => v.id === m.versionB)!;
  const games = await db.select({ winner: matches.winner, versionA: matches.versionA }).from(matches).where(eq(matches.seriesId, m.seriesId));
  const score = { a: 0, b: 0, draws: 0, played: games.length };
  for (const g of games) {
    if (g.winner === null) score.draws++;
    else if ((g.winner === 0) === (g.versionA === m.versionA)) score.a++;
    else score.b++;
  }
  return {
    id: m.id, env: m.env, kind: m.kind, playedAt: m.playedAt,
    a: { botId: va.botId, name: va.name, versionNumber: va.number },
    b: { botId: vb.botId, name: vb.name, versionNumber: vb.number },
    winner: m.winner === 0 ? 0 : m.winner === 1 ? 1 : null,
    reason: m.reason, seriesScore: score, replayAvailable: !!m.replayPath, viewerUrl: viewerUrl(m.env, m.id),
  };
}

/** Latest match between two top-5 bots of one environment, else the latest match (replays preferred). */
export async function featuredMatch(db: Db): Promise<MatchPage | null> {
  for (const replayOnly of [true, false]) {
    const withReplay = replayOnly ? [isNotNull(matches.replayPath)] : [];
    const top: string[][] = [];
    for (const e of envs()) top.push((await ladder(db, e.name)).slice(0, 5).map((r) => r.versionId));
    let best: { id: string; at: number } | null = null;
    for (const ids of top) {
      if (ids.length < 2) continue;
      const [m] = await db
        .select({ id: matches.id, at: matches.playedAt }).from(matches)
        .where(and(inArray(matches.versionA, ids), inArray(matches.versionB, ids), ...withReplay))
        .orderBy(desc(matches.playedAt), desc(matches.id)).limit(1);
      if (m && (!best || m.at.getTime() > best.at)) best = { id: m.id, at: m.at.getTime() };
    }
    if (best) return matchPage(db, best.id);
  }
  const [m] = await db.select({ id: matches.id }).from(matches).orderBy(desc(matches.playedAt), desc(matches.id)).limit(1);
  return m ? matchPage(db, m.id) : null;
}
