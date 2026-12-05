import { createHash, randomBytes } from "node:crypto";
import { and, eq } from "drizzle-orm";
import type { Db } from "@/lib/db";
import { apiTokens, users } from "@/lib/db/schema";

export type User = typeof users.$inferSelect;

export function hashToken(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}

/** The raw token is returned once; only its sha256 is stored. */
export async function createToken(db: Db, userId: string, label: string) {
  const token = "ab_" + randomBytes(32).toString("base64url");
  const [row] = await db
    .insert(apiTokens)
    .values({ userId, label, tokenHash: hashToken(token) })
    .returning({ id: apiTokens.id });
  return { token, id: row.id };
}

export async function revokeToken(db: Db, userId: string, id: string) {
  await db
    .update(apiTokens)
    .set({ revokedAt: new Date() })
    .where(and(eq(apiTokens.id, id), eq(apiTokens.userId, userId)));
}

export async function listTokens(db: Db, userId: string) {
  return db.select().from(apiTokens).where(eq(apiTokens.userId, userId)).orderBy(apiTokens.createdAt);
}

export async function userFromBearer(db: Db, req: Request): Promise<User | null> {
  const header = req.headers.get("authorization");
  const m = header?.match(/^Bearer\s+(\S+)\s*$/i);
  if (!m) return null;
  const [row] = await db
    .select({ tokenId: apiTokens.id, revokedAt: apiTokens.revokedAt, user: users })
    .from(apiTokens)
    .innerJoin(users, eq(users.id, apiTokens.userId))
    .where(eq(apiTokens.tokenHash, hashToken(m[1])));
  if (!row || row.revokedAt) return null;
  await db.update(apiTokens).set({ lastUsedAt: new Date() }).where(eq(apiTokens.id, row.tokenId));
  return row.user;
}
