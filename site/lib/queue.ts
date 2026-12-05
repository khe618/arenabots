import type { Db } from "@/lib/db";
import { bots, botVersions, jobs } from "@/lib/db/schema";
import { eq } from "drizzle-orm";

/** Stand-in; Task 8 extends this with the same signature. */
export async function enqueuePlacement(db: Db, versionId: string): Promise<void> {
  const [row] = await db
    .select({ env: bots.env })
    .from(botVersions)
    .innerJoin(bots, eq(bots.id, botVersions.botId))
    .where(eq(botVersions.id, versionId));
  if (!row) throw new Error(`unknown version ${versionId}`);
  await db.insert(jobs).values({ kind: "placement", priority: 0, env: row.env, payload: { versionId }, state: "queued" });
}
