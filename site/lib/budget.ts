import { eq } from "drizzle-orm";
import type { Db } from "@/lib/db";
import { budgetMonths } from "@/lib/db/schema";

/** Stand-in; Task 8 extends this with the same signature. */
export async function budgetNotice(db: Db, now: Date): Promise<string | null> {
  const month = now.toISOString().slice(0, 7);
  const [row] = await db.select().from(budgetMonths).where(eq(budgetMonths.month, month));
  if (!row?.spentUntilReset) return null;
  const next = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1));
  return `The monthly compute budget is spent. Your bot is queued and will be placed after the reset on ${next.toISOString().slice(0, 10)} (UTC).`;
}
