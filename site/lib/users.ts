import { sql } from "drizzle-orm";
import type { Db } from "@/lib/db";
import { users } from "@/lib/db/schema";

export async function upsertGithubUser(
  db: Db,
  p: { githubId: number; login: string; avatarUrl: string | null },
) {
  const [row] = await db
    .insert(users)
    .values(p)
    .onConflictDoUpdate({ target: users.githubId, set: { login: p.login, avatarUrl: p.avatarUrl, updatedAt: sql`now()` } })
    .returning();
  return row;
}
