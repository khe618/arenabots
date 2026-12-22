import { describe, expect, it } from "vitest";
import { eq, isNotNull } from "drizzle-orm";
import { memoryBlobStore, type BlobStore } from "@/lib/blob";
import { matches, series } from "@/lib/db/schema";
import type { Db } from "@/lib/db";
import { KEEP_BACKGROUND_PER_VERSION, prune } from "@/lib/retention";
import { addBot, freshDb } from "./fixtures";

const T0 = Date.UTC(2026, 11, 1);

async function addReplayMatch(db: Db, blob: BlobStore, kind: "placement" | "background", a: string, b: string, minute: number) {
  const [s] = await db.insert(series).values({ env: "e1", envVersion: "1", kind, versionA: a, versionB: b }).returning();
  const replayPath = `replays/${s.id}.json.gz`;
  await blob.put(replayPath, new Uint8Array([minute]));
  const [m] = await db
    .insert(matches)
    .values({ seriesId: s.id, k: 1, versionA: a, versionB: b, seed: minute, winner: 0, envVersion: "1", replayPath, playedAt: new Date(T0 + minute * 60_000) })
    .returning();
  return m;
}

describe("retention.prune", () => {
  it("keeps the latest 20 background replays per version and every placement replay", async () => {
    expect(KEEP_BACKGROUND_PER_VERSION).toBe(20);
    const db = await freshDb();
    const blob = memoryBlobStore();
    const a = await addBot(db, { name: "a" });
    const b = await addBot(db, { name: "b" });
    const bg = [];
    for (let i = 0; i < 25; i++) bg.push(await addReplayMatch(db, blob, "background", a.version.id, b.version.id, i));
    const placement = [];
    for (let i = 0; i < 3; i++) placement.push(await addReplayMatch(db, blob, "placement", a.version.id, b.version.id, i - 100));

    const out = await prune(db, blob, new Date(T0 + 86_400_000));
    expect(out.deleted).toBe(5);

    const kept = await db.select({ id: matches.id, replayPath: matches.replayPath }).from(matches).where(isNotNull(matches.replayPath));
    const keptIds = new Set(kept.map((r) => r.id));
    expect(keptIds.size).toBe(23);
    for (const m of placement) expect(keptIds.has(m.id)).toBe(true);
    for (const m of bg.slice(5)) expect(keptIds.has(m.id)).toBe(true); // the 20 most recent
    for (const m of bg.slice(0, 5)) {
      expect(keptIds.has(m.id)).toBe(false);
      expect(await blob.get(m.replayPath!)).toBeNull();
    }
    for (const m of [...placement, ...bg.slice(5)]) expect(await blob.get(m.replayPath!)).not.toBeNull();

    // Idempotent.
    expect((await prune(db, blob, new Date(T0 + 86_400_000))).deleted).toBe(0);
  });

  it("keeps a replay still among the latest 20 of its other version", async () => {
    const db = await freshDb();
    const blob = memoryBlobStore();
    const a = await addBot(db, { name: "a" });
    const b = await addBot(db, { name: "b" });
    const c = await addBot(db, { name: "c" });
    const old = await addReplayMatch(db, blob, "background", a.version.id, c.version.id, 0); // c's only match
    for (let i = 1; i <= 21; i++) await addReplayMatch(db, blob, "background", a.version.id, b.version.id, i);
    await prune(db, blob, new Date(T0 + 86_400_000));
    const [row] = await db.select().from(matches).where(eq(matches.id, old.id));
    expect(row.replayPath).not.toBeNull();
    const kept = await db.select({ id: matches.id }).from(matches).where(isNotNull(matches.replayPath));
    expect(kept.length).toBe(21); // a: 20 latest + the c match; the oldest a-b match goes
  });

  it("still nulls the path when the blob is already gone", async () => {
    const db = await freshDb();
    const blob = memoryBlobStore();
    const a = await addBot(db, { name: "a" });
    const b = await addBot(db, { name: "b" });
    const first = await addReplayMatch(db, blob, "background", a.version.id, b.version.id, 0);
    await blob.del(first.replayPath!);
    for (let i = 1; i <= 20; i++) await addReplayMatch(db, blob, "background", a.version.id, b.version.id, i);
    expect((await prune(db, blob, new Date(T0))).deleted).toBe(1);
    const [row] = await db.select().from(matches).where(eq(matches.id, first.id));
    expect(row.replayPath).toBeNull();
  });
});

describe("retention.prune with a failing blob store", () => {
  it("warns and keeps the path when a delete fails", async () => {
    const { vi } = await import("vitest");
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    const db = await freshDb();
    const blob = memoryBlobStore();
    const a = await addBot(db, { name: "a" });
    const b = await addBot(db, { name: "b" });
    const first = await addReplayMatch(db, blob, "background", a.version.id, b.version.id, 0);
    for (let i = 1; i <= 20; i++) await addReplayMatch(db, blob, "background", a.version.id, b.version.id, i);
    const failing = { ...blob, del: async () => Promise.reject(new Error("blob down")) };
    expect((await prune(db, failing, new Date(T0))).deleted).toBe(0);
    expect(warn).toHaveBeenCalled();
    const [row] = await db.select().from(matches).where(eq(matches.id, first.id));
    expect(row.replayPath).not.toBeNull();
    warn.mockRestore();
    err.mockRestore();
  });
});
