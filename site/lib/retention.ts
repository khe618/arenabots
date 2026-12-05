import { inArray, sql } from "drizzle-orm";
import type { Db } from "@/lib/db";
import type { BlobStore } from "@/lib/blob";
import { matches } from "@/lib/db/schema";

/** Background replays kept per bot version (newest first). Placement replays are never deleted. */
export const KEEP_BACKGROUND_PER_VERSION = 20;
/** Replays deleted per call, so the daily cron stays well inside its function time. */
const BATCH = 500;

/**
 * Deletes background replays beyond the latest KEEP_BACKGROUND_PER_VERSION of each version and
 * nulls their `replayPath`. A replay stays while it is among the latest of either of its two
 * versions; only replays that still exist are ranked, so repeated calls are idempotent.
 */
export async function prune(db: Db, blob: BlobStore, now: Date = new Date()): Promise<{ deleted: number }> {
  void now;
  const res = await db.execute(sql`
    with bg as (
      select m.id, m.replay_path, m.played_at, m.created_at, m.version_a, m.version_b
      from matches m join series s on s.id = m.series_id
      where s.kind = 'background' and m.replay_path is not null
    ),
    sides as (
      select id, replay_path, played_at, created_at, version_a as version_id from bg
      union all
      select id, replay_path, played_at, created_at, version_b as version_id from bg
    ),
    ranked as (
      select id, replay_path,
        row_number() over (partition by version_id order by played_at desc, created_at desc, id desc) as rn
      from sides
    )
    select id, replay_path from ranked
    group by id, replay_path
    having min(rn) > ${KEEP_BACKGROUND_PER_VERSION}
    limit ${BATCH}`);
  const rows = ((res as unknown as { rows?: unknown[] }).rows ?? (res as unknown as unknown[])) as { id: string; replay_path: string }[];
  const done: string[] = [];
  for (const r of rows) {
    try {
      await blob.del(r.replay_path);
      done.push(r.id);
    } catch (e) {
      console.error(`replay delete failed for ${r.replay_path}:`, e);
    }
  }
  if (done.length < rows.length) {
    console.warn(`retention: ${rows.length - done.length} of ${rows.length} replay deletes failed; their paths are kept for the next run`);
  }
  if (done.length) await db.update(matches).set({ replayPath: null }).where(inArray(matches.id, done));
  return { deleted: done.length };
}
