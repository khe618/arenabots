import { describe, expect, it } from "vitest";
import { makeTestDb } from "@/lib/db/test-db";
import { users, bots } from "@/lib/db/schema";

describe("schema", () => {
  it("migrates and enforces unique (userId, env) on bots", async () => {
    const db = await makeTestDb();
    const [u] = await db.insert(users).values({ githubId: 1, login: "a" }).returning();
    await db.insert(bots).values({ userId: u.id, env: "e1", name: "x" });
    const err = await db.insert(bots).values({ userId: u.id, env: "e1", name: "y" }).then(() => null, (e) => e);
    expect(err).not.toBeNull();
    const cause = (err.cause ?? err) as { code?: string; constraint?: string };
    expect(cause.code).toBe("23505");
    expect(cause.constraint).toBe("bots_user_env_unique");
    await db.insert(bots).values({ userId: u.id, env: "e2", name: "y" });
  });
});
