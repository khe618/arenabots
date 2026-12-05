import { describe, expect, it } from "vitest";
import { addBot, addMatch, addVersion, freshDb, ENV, seededRng } from "./fixtures";
import { backgroundPairs, placementOpponents } from "@/lib/matchmaking";

const NOW = new Date("2026-12-10T12:00:00Z");

describe("backgroundPairs and house bots", () => {
  it("never pairs two house bots", async () => {
    const db = await freshDb();
    const houses = [];
    for (let i = 0; i < 4; i++) houses.push((await addBot(db, { name: `h${i}`, mu: 25 + i, isHouse: true })).version.id);
    const user = await addBot(db, { name: "u", mu: 40 });
    const pairs = await backgroundPairs(db, ENV, 50, NOW, seededRng(7));
    expect(pairs.length).toBeGreaterThan(0);
    for (const [a, b] of pairs) expect(houses.includes(a) && houses.includes(b)).toBe(false);
    expect(pairs.every(([a, b]) => a === user.version.id || b === user.version.id)).toBe(true);
  });

  it("returns nothing when only house bots are active", async () => {
    const db = await freshDb();
    for (let i = 0; i < 3; i++) await addBot(db, { name: `h${i}`, isHouse: true });
    expect(await backgroundPairs(db, ENV, 10, NOW, seededRng(1))).toEqual([]);
  });
});

describe("placementOpponents", () => {
  it("picks the nearest-mu bots and excludes its own bot's other versions", async () => {
    const db = await freshDb();
    const me = await addBot(db, { name: "me", mu: 20 });
    const mine = await addVersion(db, me.bot.id, 2, { state: "queued", mu: 25 });
    const near = await addBot(db, { name: "near", mu: 26 });
    const mid = await addBot(db, { name: "mid", mu: 22 });
    const far = await addBot(db, { name: "far", mu: 40 });
    await addBot(db, { name: "inactive", mu: 25, state: "failed" });
    await addBot(db, { name: "other-env", mu: 25, env: "e2" });
    const ids = await placementOpponents(db, mine.id, 3);
    expect(ids).toEqual([near.version.id, mid.version.id, far.version.id]);
    expect(ids).not.toContain(me.version.id);
  });

  it("with only 2 house bots returns 5 ids cycling over them", async () => {
    const db = await freshDb();
    const h1 = await addBot(db, { name: "h1", mu: 24, isHouse: true });
    const h2 = await addBot(db, { name: "h2", mu: 30, isHouse: true });
    const me = await addBot(db, { name: "me", state: "queued" });
    const ids = await placementOpponents(db, me.version.id);
    expect(ids).toEqual([h1.version.id, h2.version.id, h1.version.id, h2.version.id, h1.version.id]);
  });

  it("returns nothing when no other active version exists", async () => {
    const db = await freshDb();
    const me = await addBot(db, { name: "me", state: "queued" });
    expect(await placementOpponents(db, me.version.id)).toEqual([]);
  });
});

describe("backgroundPairs", () => {
  it("never self-pairs (nor pairs two versions of one bot)", async () => {
    const db = await freshDb();
    const a = await addBot(db, { name: "a", mu: 25 });
    await addVersion(db, a.bot.id, 2, { mu: 25.01 });
    await addBot(db, { name: "b", mu: 40 });
    await addBot(db, { name: "c", mu: 10 });
    const botOf = new Map<string, string>();
    const { botVersions } = await import("@/lib/db/schema");
    for (const v of await db.select().from(botVersions)) botOf.set(v.id, v.botId);
    const pairs = await backgroundPairs(db, ENV, 50, NOW, seededRng(1));
    expect(pairs).toHaveLength(50);
    for (const [x, y] of pairs) {
      expect(x).not.toBe(y);
      expect(botOf.get(x)).not.toBe(botOf.get(y));
    }
  });

  it("avoids a pair played within 24 h when another candidate exists", async () => {
    const db = await freshDb();
    const a = await addBot(db, { name: "a", mu: 25 });
    const b = await addBot(db, { name: "b", mu: 25.1 });
    const c = await addBot(db, { name: "c", mu: 27 });
    await addMatch(db, a.version.id, b.version.id, new Date(NOW.getTime() - 3600_000));
    const pairs = await backgroundPairs(db, ENV, 40, NOW, seededRng(7));
    expect(pairs).toHaveLength(40);
    const key = (p: string[]) => [...p].sort().join("|");
    const ab = key([a.version.id, b.version.id]);
    expect(pairs.map(key)).not.toContain(ab);
    expect(pairs.some((p) => p.includes(c.version.id))).toBe(true);
  });

  it("pairs a recent opponent again once the match is older than 24 h", async () => {
    const db = await freshDb();
    const a = await addBot(db, { name: "a", mu: 25 });
    const b = await addBot(db, { name: "b", mu: 25.1 });
    await addBot(db, { name: "c", mu: 27 });
    await addMatch(db, a.version.id, b.version.id, new Date(NOW.getTime() - 25 * 3600_000));
    const pairs = await backgroundPairs(db, ENV, 40, NOW, seededRng(7));
    const key = (p: string[]) => [...p].sort().join("|");
    expect(pairs.map(key)).toContain(key([a.version.id, b.version.id]));
  });

  it("does not repeat a pair within one call while alternatives exist", async () => {
    const db = await freshDb();
    for (const n of ["a", "b", "c", "d"]) await addBot(db, { name: n, mu: 25 });
    for (const seed of [1, 2, 3, 4, 5]) {
      const pairs = await backgroundPairs(db, ENV, 3, NOW, seededRng(seed));
      const keys = pairs.map((p) => [...p].sort().join("|"));
      expect(new Set(keys).size).toBe(3);
    }
  });

  it("returns no pairs with fewer than two bots", async () => {
    const db = await freshDb();
    await addBot(db, { name: "a" });
    expect(await backgroundPairs(db, ENV, 5, NOW)).toEqual([]);
  });
});
