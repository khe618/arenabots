import { describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { makeTestDb } from "@/lib/db/test-db";
import { users, apiTokens } from "@/lib/db/schema";
import { createToken, revokeToken, userFromBearer } from "@/lib/tokens";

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
});
