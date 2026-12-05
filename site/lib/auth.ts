import { eq } from "drizzle-orm";
import { auth } from "@/auth";
import { getDb } from "@/lib/db";
import { users } from "@/lib/db/schema";
import type { User } from "@/lib/tokens";

/** The signed-in user (server components and actions), or null. */
export async function currentUser(): Promise<User | null> {
  const session = await auth();
  const id = (session?.user as { id?: string } | undefined)?.id;
  if (!id) return null;
  const db = await getDb();
  const [u] = await db.select().from(users).where(eq(users.id, id));
  return u ?? null;
}
