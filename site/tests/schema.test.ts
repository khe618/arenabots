import { describe, expect, it } from "vitest";
import { makeTestDb } from "@/lib/db/test-db";
import { users, bots } from "@/lib/db/schema";

describe("schema", () => {
  it("migrates and enforces unique (userId, env) on bots", async () => {
    const db = await makeTestDb();
    const [u] = await db.insert(users).values({ githubId: 1, login: "a" }).returning();
    await db.insert(bots).values({ userId: u.id, env: "e1", name: "x" });
    await expect(db.insert(bots).values({ userId: u.id, env: "e1", name: "y" })).rejects.toThrow();
    await db.insert(bots).values({ userId: u.id, env: "e2", name: "y" });
  });
});
