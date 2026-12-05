import { describe, expect, it } from "vitest";
import { addBot, addVersion, freshDb } from "./fixtures";
import { matches, ratingEvents, series } from "@/lib/db/schema";
import { botPage, featuredMatch, ladder, matchPage, userPage } from "@/lib/queries";
import { envs } from "@/lib/envs";
import { sparkPoints } from "@/lib/spark";
import type { Db } from "@/lib/db";

const E = envs()[0].name;

async function play(db: Db, a: string, b: string, winner: 0 | 1 | null, replayPath: string | null = null, at = new Date()) {
  const [s] = await db.insert(series).values({ env: E, envVersion: "1", kind: "background", versionA: a, versionB: b }).returning();
  const [m] = await db.insert(matches).values({ seriesId: s.id, k: 1, versionA: a, versionB: b, seed: 424242, winner, replayPath, envVersion: "1", playedAt: at }).returning();
  return m;
}

function keysDeep(x: unknown, out: string[] = []): string[] {
  if (Array.isArray(x)) x.forEach((i) => keysDeep(i, out));
  else if (x && typeof x === "object" && !(x instanceof Date)) {
    for (const [k, v] of Object.entries(x)) { out.push(k); keysDeep(v, out); }
  }
  return out;
}

describe("ladder", () => {
  it("orders by ordinal, skips non-active versions, flags house bots", async () => {
    const db = await freshDb();
    await addBot(db, { name: "low", env: E, mu: 20, sigma: 5 });
    await addBot(db, { name: "high", env: E, mu: 30, sigma: 2 });
    await addBot(db, { name: "gone", env: E, mu: 40, sigma: 1, state: "retired" });
    await addBot(db, { name: "house1", env: E, mu: 25, sigma: 4, isHouse: true });
    await addBot(db, { name: "other-env", env: "zzz", mu: 50, sigma: 1 });
    const rows = await ladder(db, E);
    expect(rows.map((r) => r.botName)).toEqual(["high", "house1", "low"]);
    expect(rows.map((r) => r.rank)).toEqual([1, 2, 3]);
    expect(rows[1].isHouse).toBe(true);
    expect(rows[0].rating).toBeCloseTo(30 - 6);
    expect(rows[0].owner).toBe("high");
  });

  it("trend is the ordinal change over the last 10 rating events", async () => {
    const db = await freshDb();
    const a = await addBot(db, { name: "a", env: E, mu: 30, sigma: 3 });
    const b = await addBot(db, { name: "b", env: E });
    const m = await play(db, a.version.id, b.version.id, 0);
    for (let i = 0; i < 12; i++) {
      await db.insert(ratingEvents).values({
        versionId: a.version.id, matchId: m.id, muBefore: 20 + i, sigmaBefore: 3, mu: 21 + i, sigma: 3, createdAt: new Date(Date.UTC(2026, 0, 1, 0, i)),
      });
    }
    const [row] = (await ladder(db, E)).filter((r) => r.botName === "a");
    // last 10 events: i=2..11 -> before mu 22, after mu 32 => +10 (sigma constant)
    expect(row.trend).toBeCloseTo(10);
  });
});

describe("pages", () => {
  it("matchPage has no seed key anywhere and builds the viewer URL", async () => {
    const db = await freshDb();
    const a = await addBot(db, { name: "a", env: E });
    const b = await addBot(db, { name: "b", env: E });
    const m = await play(db, a.version.id, b.version.id, 1, "replays/x.json.gz");
    const p = await matchPage(db, m.id);
    expect(p).not.toBeNull();
    expect(keysDeep(p).filter((k) => /seed/i.test(k))).toEqual([]);
    expect(JSON.stringify(p)).not.toContain("424242");
    expect(p!.replayAvailable).toBe(true);
    expect(p!.viewerUrl).toBe(`/viewer/${E}/index.html?replay=/api/replays/${m.id}`);
    expect(p!.seriesScore).toMatchObject({ a: 0, b: 1, draws: 0 });
    expect(await matchPage(db, "x".repeat(36))).toBeNull();
    expect(await botPage(db, "x".repeat(36))).toBeNull();
    expect(await matchPage(db, "00000000-0000-0000-0000-000000000000")).toBeNull();
  });

  it("botPage and userPage carry no seeds and list matches", async () => {
    const db = await freshDb();
    const a = await addBot(db, { name: "a", env: E });
    const b = await addBot(db, { name: "b", env: E });
    await addVersion(db, a.bot.id, 2, { state: "queued" });
    await play(db, a.version.id, b.version.id, 0);
    const bp = await botPage(db, a.bot.id);
    expect(bp!.versions).toHaveLength(2);
    expect(bp!.recentMatches).toHaveLength(1);
    expect(bp!.recentMatches[0]).toMatchObject({ opponentName: "b", result: "win" });
    expect(keysDeep(bp).filter((k) => /seed/i.test(k))).toEqual([]);
    const up = await userPage(db, "a");
    expect(up!.bots.map((x) => x.name)).toEqual(["a"]);
    expect(await userPage(db, "nobody")).toBeNull();
  });
});

describe("userPage login lookup", () => {
  it("prefers a real account over the system user, then the most recently signed-in", async () => {
    const db = await freshDb();
    const { users } = await import("@/lib/db/schema");
    await db.insert(users).values({ githubId: 0, login: "dup", isSystem: true });
    await db.insert(users).values({ githubId: 901, login: "dup", avatarUrl: "old", updatedAt: new Date("2026-01-01T00:00:00Z") });
    await db.insert(users).values({ githubId: 902, login: "dup", avatarUrl: "new", updatedAt: new Date("2026-06-01T00:00:00Z") });
    expect((await userPage(db, "dup"))!.user.avatarUrl).toBe("new");
  });
});

describe("featuredMatch", () => {
  it("prefers a match between top-5 bots, else the latest", async () => {
    const db = await freshDb();
    expect(await featuredMatch(db)).toBeNull();
    const top = [];
    for (let i = 0; i < 5; i++) top.push(await addBot(db, { name: `t${i}`, env: E, mu: 40 - i, sigma: 1 }));
    const weak = await addBot(db, { name: "weak", env: E, mu: 5, sigma: 1 });
    const old = await play(db, top[0].version.id, top[1].version.id, 0, "replays/o", new Date(Date.UTC(2026, 0, 1)));
    await play(db, top[0].version.id, weak.version.id, 0, "replays/n", new Date(Date.UTC(2026, 0, 2)));
    expect((await featuredMatch(db))!.id).toBe(old.id);
    // only weak matches: falls back to latest
    const db2 = await freshDb();
    const x = await addBot(db2, { name: "x", env: E, mu: 40, sigma: 1 });
    const y = await addBot(db2, { name: "y", env: E, mu: 1, sigma: 1 });
    const m2 = await play(db2, x.version.id, y.version.id, 0, "replays/z");
    for (let i = 0; i < 5; i++) await addBot(db2, { name: `f${i}`, env: E, mu: 30 + i, sigma: 1 });
    expect((await featuredMatch(db2))!.id).toBe(m2.id);
  });
});

describe("sparkline and history order", () => {
  it("increasing values map to decreasing y", () => {
    const pts = sparkPoints([1, 2, 5, 9]);
    for (let i = 1; i < pts.length; i++) expect(pts[i].y).toBeLessThan(pts[i - 1].y);
    expect(pts[0].x).toBe(0);
  });
  it("botPage history follows insertion order across series with tied timestamps and uuid-random ids", async () => {
    const db = await freshDb();
    const a = await addBot(db, { name: "a", env: E });
    const b = await addBot(db, { name: "b", env: E });
    const tie = new Date(Date.UTC(2026, 0, 1));
    await db.transaction(async (tx) => {
      for (let n = 1; n <= 6; n++) {
        const [s] = await tx.insert(series).values({ env: E, envVersion: "1", kind: "background", versionA: a.version.id, versionB: b.version.id, createdAt: tie }).returning();
        const [m] = await tx.insert(matches).values({ seriesId: s.id, k: 1, versionA: a.version.id, versionB: b.version.id, seed: 1, winner: 0, envVersion: "1", playedAt: tie }).returning();
        await tx.insert(ratingEvents).values({ versionId: a.version.id, matchId: m.id, muBefore: 20 + n, sigmaBefore: 3, mu: 21 + n, sigma: 3, createdAt: tie });
      }
    });
    const bp = await botPage(db, a.bot.id);
    const r = bp!.history.map((h) => h.rating);
    expect(r).toHaveLength(6);
    expect(r).toEqual([...r].sort((x, y) => x - y));
    const [row] = (await ladder(db, E)).filter((x) => x.botName === "a");
    expect(row.trend).toBeCloseTo(6); // 6 events, +1 mu each
  });
});
