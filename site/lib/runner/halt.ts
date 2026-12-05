import { eq, ne } from "drizzle-orm";
import type { Db } from "@/lib/db";
import { runnerHalts } from "@/lib/db/schema";

export const HALT_NOTICE = "The ladder runner is paused: its snapshot is out of date. Queued bots will be played once it is rebuilt.";

/** Records that the harness in `snapshotId` refused its jobs (stale env versions). */
export async function haltRunner(db: Db, snapshotId: string, reason: string): Promise<void> {
  await db
    .insert(runnerHalts)
    .values({ snapshotId, reason: reason.slice(0, 500) })
    .onConflictDoUpdate({ target: runnerHalts.snapshotId, set: { reason: reason.slice(0, 500) } });
}

/** True while `snapshotId` is halted. Halts of other (older) snapshot ids are cleared. */
export async function runnerHalted(db: Db, snapshotId: string | undefined): Promise<boolean> {
  if (!snapshotId) return false;
  await db.delete(runnerHalts).where(ne(runnerHalts.snapshotId, snapshotId));
  const rows = await db.select({ id: runnerHalts.snapshotId }).from(runnerHalts).where(eq(runnerHalts.snapshotId, snapshotId));
  return rows.length > 0;
}
