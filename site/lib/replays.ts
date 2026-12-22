import { eq } from "drizzle-orm";
import type { Db } from "@/lib/db";
import type { BlobStore } from "@/lib/blob";
import { matches } from "@/lib/db/schema";

export const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const notFound = () => new Response("not found", { status: 404 });

/** Replay JSON (stored gzipped) for a match; 404 when expired (null path) or the blob never landed. */
export async function serveReplay(db: Db, blob: BlobStore, matchId: string): Promise<Response> {
  if (!UUID.test(matchId)) return notFound();
  const [m] = await db.select({ replayPath: matches.replayPath }).from(matches).where(eq(matches.id, matchId));
  if (!m?.replayPath) return notFound();
  const stream = await blob.get(m.replayPath);
  if (!stream) return notFound();
  // Decompress here: Next/the platform drops or double-applies a handler's Content-Encoding, so we
  // send plain JSON and let the platform compress it.
  return new Response(stream.pipeThrough(new DecompressionStream("gzip") as unknown as ReadableWritablePair<Uint8Array, Uint8Array>), {
    status: 200,
    headers: {
      "Content-Type": "application/json",
      "Cache-Control": "public, max-age=31536000, immutable",
    },
  });
}
