import { describe, expect, it } from "vitest";
import { gzipSync } from "node:zlib";
import { memoryBlobStore } from "@/lib/blob";
import { envs } from "@/lib/envs";
import { matches, series } from "@/lib/db/schema";
import { serveReplay } from "@/lib/replays";
import { addBot, freshDb } from "./fixtures";

const E = envs()[0].name;

async function setup(replayPath: string | null) {
  const db = await freshDb();
  const a = await addBot(db, { name: "a", env: E });
  const b = await addBot(db, { name: "b", env: E });
  const [s] = await db.insert(series).values({ env: E, envVersion: "1", kind: "background", versionA: a.version.id, versionB: b.version.id }).returning();
  const [m] = await db.insert(matches).values({ seriesId: s.id, k: 1, versionA: a.version.id, versionB: b.version.id, seed: 7, winner: 0, replayPath, envVersion: "1" }).returning();
  return { db, m };
}

describe("serveReplay", () => {
  it("returns the decompressed JSON with the exact headers", async () => {
    const { db, m } = await setup("replays/p.json.gz");
    const blob = memoryBlobStore();
    const json = '{"frames":[]}';
    const bytes = new Uint8Array(gzipSync(Buffer.from(json)));
    await blob.put("replays/p.json.gz", bytes);
    const res = await serveReplay(db, blob, m.id);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-encoding")).toBeNull();
    expect(res.headers.get("content-type")).toBe("application/json");
    expect(res.headers.get("cache-control")).toBe("public, max-age=31536000, immutable");
    expect(await res.text()).toBe(json);
  });
  it("404 when replayPath is null", async () => {
    const { db, m } = await setup(null);
    expect((await serveReplay(db, memoryBlobStore(), m.id)).status).toBe(404);
  });
  it("404 (not 500) when the blob is missing", async () => {
    const { db, m } = await setup("replays/missing.json.gz");
    expect((await serveReplay(db, memoryBlobStore(), m.id)).status).toBe(404);
  });
  it("404 for unknown or malformed ids", async () => {
    const { db } = await setup(null);
    expect((await serveReplay(db, memoryBlobStore(), "00000000-0000-0000-0000-000000000000")).status).toBe(404);
    expect((await serveReplay(db, memoryBlobStore(), "not-a-uuid")).status).toBe(404);
  });
});
