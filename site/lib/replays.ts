import { eq } from "drizzle-orm";
import type { Db } from "@/lib/db";
import type { BlobStore } from "@/lib/blob";
import { matches } from "@/lib/db/schema";

export const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const notFound = () => new Response("not found", { status: 404 });

/** Gzipped replay for a match; 404 when expired (null path) or the blob never landed. */
export async function serveReplay(db: Db, blob: BlobStore, matchId: string): Promise<Response> {
  if (!UUID.test(matchId)) return notFound();
  const [m] = await db.select({ replayPath: matches.replayPath }).from(matches).where(eq(matches.id, matchId));
  if (!m?.replayPath) return notFound();
  const stream = await blob.get(m.replayPath);
  if (!stream) return notFound();
  return new Response(stream, {
    status: 200,
    headers: {
      "Content-Type": "application/json",
      "Content-Encoding": "gzip",
      "Cache-Control": "public, max-age=31536000, immutable",
    },
  });
}
