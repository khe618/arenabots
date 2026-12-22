import { describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { makeTestDb } from "@/lib/db/test-db";
import { users, jobs, botVersions, budgetMonths, bots } from "@/lib/db/schema";
import { createToken, revokeToken } from "@/lib/tokens";
import { memoryBlobStore } from "@/lib/blob";
import { envs } from "@/lib/envs";
import { handleCreateSubmission, handleFinalize, handleMyBots, isUniqueViolation, SUPERSEDED } from "@/lib/submissions";

const ENV = envs()[0].name;
const SHA = "a".repeat(64);

async function setup() {
  const db = await makeTestDb();
  const blob = memoryBlobStore();
  const [u] = await db.insert(users).values({ githubId: 1, login: "alice" }).returning();
  const { token } = await createToken(db, u.id, "t");
  return { db, blob, u, token };
}
const post = (token: string | null, body: unknown) =>
  new Request("http://x/api/submissions", {
    method: "POST",
    headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}) },
    body: JSON.stringify(body),
  });
const authed = (token: string, url = "http://x/api/me/bots") => new Request(url, { headers: { authorization: `Bearer ${token}` } });
const fin = (token: string | null) =>
  new Request("http://x/f", { method: "POST", headers: token ? { authorization: `Bearer ${token}` } : {} });

async function submit(db: Awaited<ReturnType<typeof setup>>["db"], blob: ReturnType<typeof memoryBlobStore>, token: string, size = 10, extra = {}) {
  const res = await handleCreateSubmission(db, blob, post(token, { env: ENV, size, sha256: SHA, ...extra }));
  return { res, body: await res.json() };
}

describe("submissions", () => {
  it("test_submit_finalize_happy_path", async () => {
    const { db, blob, token } = await setup();
    const { res, body } = await submit(db, blob, token);
    expect(res.status).toBe(200);
    expect(body.number).toBe(1);
    expect(body.pathname).toBe(`bots/${body.versionId}.zip`);
    await blob.put(body.pathname, new Uint8Array(10));
    const f = await handleFinalize(db, blob, fin(token), body.versionId);
    expect(f.status).toBe(200);
    expect(await f.json()).toEqual({ state: "queued", notice: null });
    const [v] = await db.select().from(botVersions).where(eq(botVersions.id, body.versionId));
    expect(v.state).toBe("queued");
    const js = await db.select().from(jobs);
    expect(js).toHaveLength(1);
    expect(js[0]).toMatchObject({ kind: "placement", priority: 0, env: ENV, state: "queued", payload: { versionId: body.versionId } });
    const me = await (await handleMyBots(db, authed(token))).json();
    expect(me.bots[0]).toMatchObject({ env: ENV, name: "alice" });
    expect(me.bots[0].versions[0]).toMatchObject({ number: 1, state: "queued", games: 0 });
    expect(me.bots[0].versions[0].rating.ordinal).toBeCloseTo(0, 4);
    expect(me.bots[0].recentMatches).toEqual([]);
    expect(me.notice).toBeNull();
  });

  it("test_auth_failures", async () => {
    const { db, blob, u, token } = await setup();
    const { id } = await createToken(db, u.id, "gone");
    const revoked = (await createToken(db, u.id, "r"));
    await revokeToken(db, u.id, revoked.id);
    const bodies: string[] = [];
    for (const t of [null, "garbage", revoked.token]) {
      const r = await handleCreateSubmission(db, blob, post(t, { env: ENV, size: 1, sha256: SHA }));
      expect(r.status).toBe(401);
      bodies.push(await r.text());
      const r2 = await handleMyBots(db, t ? authed(t) : new Request("http://x/api/me/bots"));
      expect(r2.status).toBe(401);
      const r3 = await handleFinalize(db, blob, fin(t), "00000000-0000-0000-0000-000000000000");
      expect(r3.status).toBe(401);
    }
    expect(new Set(bodies).size).toBe(1);
    void id;

    const { body } = await submit(db, blob, token);
    await blob.put(body.pathname, new Uint8Array(10));
    const [bob] = await db.insert(users).values({ githubId: 2, login: "bob" }).returning();
    const bobTok = (await createToken(db, bob.id, "b")).token;
    const other = await handleFinalize(db, blob, fin(bobTok), body.versionId);
    const missing = await handleFinalize(db, blob, fin(bobTok), "00000000-0000-0000-0000-000000000000");
    const junk = await handleFinalize(db, blob, fin(bobTok), "not-a-uuid");
    expect(other.status).toBe(404);
    const missingText = await missing.text();
    expect(await other.text()).toBe(missingText);
    expect(await junk.text()).toBe(missingText);
  });

  it("test_rate_limit_sixth_submit_429", async () => {
    const { db, blob, token } = await setup();
    const t0 = new Date("2026-12-01T00:00:00Z");
    for (let i = 0; i < 5; i++) {
      const r = await handleCreateSubmission(db, blob, post(token, { env: ENV, size: 1, sha256: SHA }), t0);
      expect(r.status).toBe(200);
    }
    // age the rows so the oldest is 1h old
    const hourAgo = new Date(Date.now() - 3600_000);
    await db.update(botVersions).set({ createdAt: hourAgo });
    const r = await handleCreateSubmission(db, blob, post(token, { env: ENV, size: 1, sha256: SHA }));
    expect(r.status).toBe(429);
    const b = await r.json();
    expect(b.error).toBeTruthy();
    expect(b.retryAfter).toBeGreaterThan(23 * 3600 - 5);
    expect(b.retryAfter).toBeLessThanOrEqual(23 * 3600 + 5);
  });

  it("test_rate_limited_submit_does_not_rename_or_add_version", async () => {
    const { db, blob, token } = await setup();
    for (let i = 0; i < 5; i++) expect((await submit(db, blob, token, 1, { name: "first" })).res.status).toBe(200);
    const { res } = await submit(db, blob, token, 1, { name: "renamed" });
    expect(res.status).toBe(429);
    const all = await db.select().from(bots);
    expect(all.map((x) => x.name)).toEqual(["first"]);
    expect(await db.select().from(botVersions)).toHaveLength(5);
  });

  it("test_size_cap_and_unknown_env_400", async () => {
    const { db, blob, token } = await setup();
    const big = await handleCreateSubmission(db, blob, post(token, { env: ENV, size: 20 * 1024 * 1024 + 1, sha256: SHA }));
    expect(big.status).toBe(400);
    const ok = await handleCreateSubmission(db, blob, post(token, { env: ENV, size: 20 * 1024 * 1024, sha256: SHA }));
    expect(ok.status).toBe(200);
    const bad = await handleCreateSubmission(db, blob, post(token, { env: "nope", size: 1, sha256: SHA }));
    expect(bad.status).toBe(400);
  });

  it("test_finalize_size_mismatch_400", async () => {
    const { db, blob, token } = await setup();
    const { body } = await submit(db, blob, token, 10);
    await blob.put(body.pathname, new Uint8Array(11));
    const f = await handleFinalize(db, blob, fin(token), body.versionId);
    expect(f.status).toBe(400);
    const [v] = await db.select().from(botVersions).where(eq(botVersions.id, body.versionId));
    expect(v.state).toBe("uploaded");
    expect(await db.select().from(jobs)).toHaveLength(0);
  });

  it("test_finalize_when_budget_spent_queues_with_notice", async () => {
    const { db, blob, token } = await setup();
    const now = new Date();
    await db.insert(budgetMonths).values({ month: now.toISOString().slice(0, 7), spentUntilReset: true });
    const { body } = await submit(db, blob, token);
    await blob.put(body.pathname, new Uint8Array(10));
    const f = await handleFinalize(db, blob, fin(token), body.versionId, now);
    const j = await f.json();
    expect(j.state).toBe("queued");
    const next = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1)).toISOString().slice(0, 10);
    expect(j.notice).toContain(next);
  });

  it("test_resubmit_is_new_version_same_bot", async () => {
    const { db, blob, token } = await setup();
    const a = await submit(db, blob, token, 10, { name: "robo" });
    const b = await submit(db, blob, token);
    expect(b.body.number).toBe(2);
    expect(await db.select().from(bots)).toHaveLength(1);
    expect((await db.select().from(bots))[0].name).toBe("robo");
    const [v1, v2] = await Promise.all([a.body.versionId, b.body.versionId].map(async (id) => (await db.select().from(botVersions).where(eq(botVersions.id, id)))[0]));
    expect(v1.botId).toBe(v2.botId);
  });

  it("finalizing supersedes older versions of the bot still queued, not one already placing", async () => {
    const { db, blob, token } = await setup();
    const vs = [];
    for (let i = 0; i < 3; i++) {
      const { body } = await submit(db, blob, token);
      await blob.put(body.pathname, new Uint8Array(10));
      vs.push(body.versionId as string);
    }
    expect((await handleFinalize(db, blob, fin(token), vs[0])).status).toBe(200);
    expect((await handleFinalize(db, blob, fin(token), vs[1])).status).toBe(200);
    const state = async (id: string) => (await db.select().from(botVersions).where(eq(botVersions.id, id)))[0].state;
    const jobOf = async (id: string) => (await db.select().from(jobs)).find((j) => (j.payload as { versionId: string }).versionId === id)!;
    expect(await state(vs[0])).toBe("retired");
    expect(await jobOf(vs[0])).toMatchObject({ state: "done", error: SUPERSEDED });
    expect(await jobOf(vs[1])).toMatchObject({ state: "queued" });
    // v2 starts placing; finalizing v3 leaves it alone.
    await db.update(botVersions).set({ state: "placing" }).where(eq(botVersions.id, vs[1]));
    expect((await handleFinalize(db, blob, fin(token), vs[2])).status).toBe(200);
    expect(await state(vs[1])).toBe("placing");
    expect(await jobOf(vs[1])).toMatchObject({ state: "queued" });
    expect(await state(vs[2])).toBe("queued");
  });

  it("finalizing twice 404s the second time", async () => {
    const { db, blob, token } = await setup();
    const { body } = await submit(db, blob, token);
    await blob.put(body.pathname, new Uint8Array(10));
    expect((await handleFinalize(db, blob, fin(token), body.versionId)).status).toBe(200);
    expect((await handleFinalize(db, blob, fin(token), body.versionId)).status).toBe(404);
    expect(await db.select().from(jobs)).toHaveLength(1);
  });

  it("memory blob upload tokens are scoped to pathname and size", async () => {
    const blob = memoryBlobStore();
    const g = await blob.issueUploadToken("bots/x.zip", 5);
    expect(blob.acceptUpload(g.clientToken, "bots/y.zip", new Uint8Array(1))).toBe(401);
    expect(blob.acceptUpload("bad", "bots/x.zip", new Uint8Array(1))).toBe(401);
    expect(blob.acceptUpload(g.clientToken, "bots/x.zip", new Uint8Array(6))).toBe(413);
    expect(blob.acceptUpload(g.clientToken, "bots/x.zip", new Uint8Array(5))).toBe(200);
    expect(await blob.head("bots/x.zip")).toEqual({ size: 5 });
  });

  it("memory upload grants expire after 15 minutes and are single use", async () => {
    const blob = memoryBlobStore();
    const g = await blob.issueUploadToken("bots/x.zip", 5);
    expect(blob.acceptUpload(g.clientToken, "bots/x.zip", new Uint8Array(1), Date.now() + 16 * 60_000)).toBe(401);
    const g2 = await blob.issueUploadToken("bots/x.zip", 5);
    expect(blob.acceptUpload(g2.clientToken, "bots/x.zip", new Uint8Array(1), Date.now() + 14 * 60_000)).toBe(200);
    expect(blob.acceptUpload(g2.clientToken, "bots/x.zip", new Uint8Array(1))).toBe(401);
  });

  it("failing issueUploadToken leaves no orphan version", async () => {
    const { db, blob, token } = await setup();
    const broken = { ...blob, issueUploadToken: async () => { throw new Error("blob down"); } };
    await expect(handleCreateSubmission(db, broken, post(token, { env: ENV, size: 1, sha256: SHA }))).rejects.toThrow("blob down");
    expect(await db.select().from(botVersions)).toHaveLength(0);
  });

  it("unique violation maps to 409", async () => {
    const { db, blob, token } = await setup();
    expect(isUniqueViolation({ cause: { code: "23505" } })).toBe(true);
    expect(isUniqueViolation(new Error("x"))).toBe(false);
    const racing = Object.create(db);
    racing.transaction = async () => { throw Object.assign(new Error("dup"), { code: "23505" }); };
    const r = await handleCreateSubmission(racing, blob, post(token, { env: ENV, size: 1, sha256: SHA }));
    expect(r.status).toBe(409);
    expect(await r.json()).toEqual({ error: "another submission is in progress; retry" });
  });
});
