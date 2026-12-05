import { describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { makeTestDb } from "@/lib/db/test-db";
import { upsertGithubUser } from "@/lib/users";
import { users, apiTokens } from "@/lib/db/schema";
import { createToken, revokeToken, userFromBearer, TokenLimitError } from "@/lib/tokens";

async function setup() {
  const db = await makeTestDb();
  const [u] = await db.insert(users).values({ githubId: 7, login: "alice" }).returning();
  return { db, u };
}
const req = (auth?: string) => new Request("http://x/api", { headers: auth ? { authorization: auth } : {} });

describe("tokens", () => {
  it("test_create_then_authenticate", async () => {
    const { db, u } = await setup();
    const { token, id } = await createToken(db, u.id, "laptop");
    expect(token).toMatch(/^ab_[A-Za-z0-9_-]{43}$/);
    const user = await userFromBearer(db, req(`Bearer ${token}`));
    expect(user?.id).toBe(u.id);
    const [row] = await db.select().from(apiTokens).where(eq(apiTokens.id, id));
    expect(row.lastUsedAt).not.toBeNull();
  });

  it("test_revoked_token_rejected", async () => {
    const { db, u } = await setup();
    const { token, id } = await createToken(db, u.id, "x");
    await revokeToken(db, u.id, id);
    expect(await userFromBearer(db, req(`Bearer ${token}`))).toBeNull();
  });

  it("revoke ignores other users' tokens", async () => {
    const { db, u } = await setup();
    const [v] = await db.insert(users).values({ githubId: 8, login: "bob" }).returning();
    const { token, id } = await createToken(db, u.id, "x");
    await revokeToken(db, v.id, id);
    expect((await userFromBearer(db, req(`Bearer ${token}`)))?.id).toBe(u.id);
  });

  it("test_garbage_and_missing_header_return_null", async () => {
    const { db } = await setup();
    expect(await userFromBearer(db, req())).toBeNull();
    expect(await userFromBearer(db, req("Bearer nope"))).toBeNull();
    expect(await userFromBearer(db, req("Basic abc"))).toBeNull();
    expect(await userFromBearer(db, req("Bearer "))).toBeNull();
  });

  it("test_only_hash_stored", async () => {
    const { db, u } = await setup();
    const { token } = await createToken(db, u.id, "x");
    const rows = await db.select().from(apiTokens);
    expect(JSON.stringify(rows)).not.toContain(token);
    expect(rows[0].tokenHash).toMatch(/^[0-9a-f]{64}$/);
  });

  it("caps active tokens at 20; revoking frees a slot", async () => {
    const { db, u } = await setup();
    let first = "";
    for (let i = 0; i < 20; i++) {
      const r = await createToken(db, u.id, `t${i}`);
      if (i === 0) first = r.id;
    }
    await expect(createToken(db, u.id, "x")).rejects.toBeInstanceOf(TokenLimitError);
    await revokeToken(db, u.id, first);
    await createToken(db, u.id, "ok");
  });

  it("revoke with non-UUID id is a no-op", async () => {
    const { db, u } = await setup();
    await expect(revokeToken(db, u.id, "not-a-uuid")).resolves.toBeUndefined();
  });

  it("lastUsedAt is throttled to 60s", async () => {
    const { db, u } = await setup();
    const { token, id } = await createToken(db, u.id, "x");
    await userFromBearer(db, req(`Bearer ${token}`));
    const [a] = await db.select().from(apiTokens).where(eq(apiTokens.id, id));
    await userFromBearer(db, req(`Bearer ${token}`));
    const [b] = await db.select().from(apiTokens).where(eq(apiTokens.id, id));
    expect(b.lastUsedAt!.getTime()).toBe(a.lastUsedAt!.getTime());
  });
});

describe("upsertGithubUser", () => {
  it("inserts then updates by githubId", async () => {
    const db = await makeTestDb();
    const a = await upsertGithubUser(db, { githubId: 5, login: "old", avatarUrl: null });
    const b = await upsertGithubUser(db, { githubId: 5, login: "new", avatarUrl: "http://a" });
    expect(b.id).toBe(a.id);
    expect(b.login).toBe("new");
    expect(b.avatarUrl).toBe("http://a");
    expect(await db.select().from(users)).toHaveLength(1);
  });
});
