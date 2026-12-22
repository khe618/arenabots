import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { and, eq, inArray, or, sql } from "drizzle-orm";
import { makeTestDb } from "@/lib/db/test-db";
import type { Db } from "@/lib/db";
import { bots, botVersions, matches, ratingEvents, runs, series, users } from "@/lib/db/schema";
import { memoryBlobStore, type MemoryBlobStore } from "@/lib/blob";
import { envs } from "@/lib/envs";
import { createToken } from "@/lib/tokens";
import { handleCreateSubmission, handleFinalize } from "@/lib/submissions";
import { localDriver, repoVenvPython } from "@/lib/runner/local";
import { runOnce } from "@/lib/runner/run";
import { seed } from "@/scripts/seed";

const ENV = envs()[0];
const PY = repoVenvPython();
const HAVE_VENV = fs.existsSync(PY);
const HOUSE = ENV.house_bots[0];
const LONG = 600_000;

let tmpRoot: string;
function tmp(): string {
  tmpRoot ??= fs.mkdtempSync(path.join(os.tmpdir(), "arenabots-e2e-"));
  return fs.mkdtempSync(path.join(tmpRoot, "b-"));
}

/** Directory of a house bot as installed in the repo venv (the env name comes from envs.json). */
function houseDir(name: string): string {
  return execFileSync(
    PY,
    ["-c", "import sys; from arenabots.registry import get_env; print(get_env(sys.argv[1]).house_bots[sys.argv[2]])", ENV.name, name],
    { encoding: "utf8" },
  ).trim();
}

function zipDir(dir: string): Uint8Array {
  const out = path.join(tmp(), "bot.zip");
  execFileSync(PY, [
    "-c",
    [
      "import os, sys, zipfile",
      "src, out = sys.argv[1], sys.argv[2]",
      "with zipfile.ZipFile(out, 'w', zipfile.ZIP_DEFLATED) as z:",
      "    for root, dirs, files in os.walk(src):",
      "        dirs[:] = [d for d in dirs if d != '__pycache__']",
      "        for f in files:",
      "            p = os.path.join(root, f)",
      "            z.write(p, os.path.relpath(p, src))",
    ].join("\n"),
    dir,
    out,
  ]);
  return new Uint8Array(fs.readFileSync(out));
}

function botFromSource(agentPy: string): string {
  const d = tmp();
  fs.writeFileSync(path.join(d, "agent.py"), agentPy);
  return d;
}

async function setup() {
  const db = (await makeTestDb()) as unknown as Db;
  const blob = memoryBlobStore();
  await seed(db);
  const [u] = await db.insert(users).values({ githubId: 77, login: "alice" }).returning();
  const { token } = await createToken(db, u.id, "t");
  return { db, blob, token, driver: localDriver(PY) };
}

async function submit(db: Db, blob: MemoryBlobStore, token: string, zip: Uint8Array): Promise<string> {
  const sha256 = createHash("sha256").update(zip).digest("hex");
  const res = await handleCreateSubmission(
    db,
    blob,
    new Request("http://x/api/submissions", {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
      body: JSON.stringify({ env: ENV.name, size: zip.byteLength, sha256 }),
    }),
  );
  expect(res.status).toBe(200);
  const body = await res.json();
  await blob.put(body.pathname, zip);
  const f = await handleFinalize(db, blob, new Request("http://x/f", { method: "POST", headers: { authorization: `Bearer ${token}` } }), body.versionId);
  expect(f.status).toBe(200);
  return body.versionId;
}

async function runUntilIdle(db: Db, blob: MemoryBlobStore, driver: ReturnType<typeof localDriver>) {
  for (let i = 0; i < 10; i++) {
    const r = await runOnce(db, blob, driver, new Date());
    expect(r.error).toBeUndefined();
    if (!r.more) return;
  }
  throw new Error("runner never went idle");
}

async function version(db: Db, id: string) {
  const [v] = await db.select().from(botVersions).where(eq(botVersions.id, id));
  return v;
}

async function matchesOf(db: Db, id: string) {
  return db.select().from(matches).where(or(eq(matches.versionA, id), eq(matches.versionB, id)));
}

describe.skipIf(!HAVE_VENV)("runner end to end (local driver, real harness)", () => {
  it("test_submit_to_active", { timeout: LONG }, async () => {
    const { db, blob, token, driver } = await setup();
    const vid = await submit(db, blob, token, zipDir(houseDir(HOUSE)));
    await runUntilIdle(db, blob, driver);

    const v = await version(db, vid);
    expect(v.state).toBe("active");
    expect(v.games).toBe(10);
    expect(v.wins + v.draws + v.losses).toBe(10);
    expect(JSON.stringify(v.checkReport)).not.toMatch(/seed/i);
    const evs = await db.select().from(ratingEvents).where(eq(ratingEvents.versionId, vid));
    expect(evs).toHaveLength(10);

    const ms = await matchesOf(db, vid);
    expect(ms).toHaveLength(10);
    for (const m of ms) {
      expect(m.replayPath).toBe(`replays/${m.id}.json.gz`);
      expect(await blob.head(m.replayPath!)).not.toBeNull();
      expect(Number.isInteger(m.seed)).toBe(true);
      expect(m.envVersion).toBe(ENV.version);
      expect(m.replaySchema).toBe(ENV.replay_schema);
    }
    const ss = await db.select().from(series).where(eq(series.kind, "placement"));
    expect(ss).toHaveLength(5);

    const [bot] = await db.select().from(bots).where(eq(bots.id, v.botId));
    expect(bot.activeVersionId).toBe(vid);
    const rs = await db.select().from(runs);
    expect(rs.every((r) => r.state === "done")).toBe(true);
  });

  it("test_placement_with_crashing_bot_finishes", { timeout: LONG }, async () => {
    const { db, blob, token, driver } = await setup();
    // Passes the server check (played on side 0) but raises in act whenever it plays side 1.
    const crasher = botFromSource(
      [
        "class Agent:",
        "    def reset(self, info):",
        "        self.side = int(info.get('side', 0))",
        "    def act(self, obs):",
        "        if self.side == 1:",
        "            raise RuntimeError('boom')",
        "        return [0.0, 0.0, 0.0, 0.0]",
        "",
      ].join("\n"),
    );
    const crashId = await submit(db, blob, token, zipDir(crasher));
    await runUntilIdle(db, blob, driver);
    const c = await version(db, crashId);
    expect(c.state).toBe("active");
    expect(c.games).toBe(10);
    expect(c.losses).toBeGreaterThanOrEqual(5);
    const forfeits = (await matchesOf(db, crashId)).filter((m) => (m.versionA === crashId ? m.forfeitA : m.forfeitB));
    expect(forfeits.length).toBeGreaterThanOrEqual(5);

    const [bob] = await db.insert(users).values({ githubId: 78, login: "bob" }).returning();
    const bobTok = (await createToken(db, bob.id, "t")).token;
    const broken = botFromSource("class Agent:\n    def reset(self, info)\n        pass\n");
    const brokenId = await submit(db, blob, bobTok, zipDir(broken));
    await runUntilIdle(db, blob, driver);
    const b = await version(db, brokenId);
    expect(b.state).toBe("failed");
    const report = b.checkReport as { ok: boolean; problems: string[] };
    expect(report.ok).toBe(false);
    expect(report.problems.length).toBeGreaterThan(0);
    expect(report.problems.join("\n")).toMatch(/agent\.py/);
    expect(await matchesOf(db, brokenId)).toHaveLength(0);
    expect(b.games).toBe(0);

    const placing = await db.select().from(botVersions).where(inArray(botVersions.state, ["placing", "queued"]));
    expect(placing).toHaveLength(0);
  });

  it("test_resubmit_retires_previous", { timeout: LONG }, async () => {
    const { db, blob, token, driver } = await setup();
    const zip = zipDir(houseDir(HOUSE));
    const v1 = await submit(db, blob, token, zip);
    await runUntilIdle(db, blob, driver);
    expect((await version(db, v1)).state).toBe("active");

    const v2 = await submit(db, blob, token, zip);
    await runUntilIdle(db, blob, driver);
    const a = await version(db, v1);
    const b = await version(db, v2);
    expect(b.state).toBe("active");
    expect(a.state).toBe("retired");
    expect(a.games).toBe(10); // the old version keeps its record
    const [bot] = await db.select().from(bots).where(eq(bots.id, b.botId));
    expect(bot.activeVersionId).toBe(v2);
    const active = await db
      .select()
      .from(botVersions)
      .where(and(eq(botVersions.botId, b.botId), eq(botVersions.state, "active")));
    expect(active).toHaveLength(1);
  });

  it("test_background_runs_when_queue_empty", { timeout: LONG }, async () => {
    const { db, blob, token, driver } = await setup();
    await submit(db, blob, token, zipDir(houseDir(HOUSE)));
    await runUntilIdle(db, blob, driver);
    const count = async () => (await db.select({ n: sql<number>`count(*)::int` }).from(matches))[0].n;
    const before = await count();

    const r = await runOnce(db, blob, driver, new Date());
    expect(r.ran).toBe(true);
    expect(r.error).toBeUndefined();
    const after = await count();
    expect(after).toBeGreaterThan(before);
    const bg = await db.select().from(series).where(eq(series.kind, "background"));
    expect(bg.length).toBeGreaterThan(0);
    for (const s of bg) {
      const ms = await db.select().from(matches).where(eq(matches.seriesId, s.id));
      expect(ms).toHaveLength(2);
      for (const m of ms) expect(await blob.head(m.replayPath!)).not.toBeNull();
    }
  });
});

describe("kick endpoint", () => {
  it("test_kick_requires_secret", async () => {
    const prev = process.env.KICK_SECRET;
    process.env.KICK_SECRET = "right-secret";
    try {
      const { POST } = await import("@/app/api/runner/kick/route");
      const none = await POST(new Request("http://x/api/runner/kick", { method: "POST" }));
      expect(none.status).toBe(401);
      const wrong = await POST(new Request("http://x/api/runner/kick", { method: "POST", headers: { "x-kick-secret": "wrong" } }));
      expect(wrong.status).toBe(401);
      const prefix = await POST(new Request("http://x/api/runner/kick", { method: "POST", headers: { "x-kick-secret": "right-secre" } }));
      expect(prefix.status).toBe(401);
      delete process.env.KICK_SECRET;
      const unset = await POST(new Request("http://x/api/runner/kick", { method: "POST", headers: { "x-kick-secret": "" } }));
      expect(unset.status).toBe(401);
    } finally {
      if (prev === undefined) delete process.env.KICK_SECRET;
      else process.env.KICK_SECRET = prev;
    }
  });
});
