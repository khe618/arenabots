import { after } from "next/server";
import { getDb } from "@/lib/db";
import { getBlob } from "@/lib/blob";
import { prune } from "@/lib/retention";
import { kickFrom } from "@/lib/runner/kick";
import { bearerOk } from "@/lib/secret";

export const dynamic = "force-dynamic";
export const maxDuration = 300;

/**
 * Daily (vercel.json, 06:00 UTC): prune old background replays, then one runner kick. The kick goes
 * through /api/runner/kick so the run gets that function's own 300 s, not what pruning left.
 */
export async function GET(req: Request) {
  if (!bearerOk(req.headers.get("authorization"), process.env.CRON_SECRET)) {
    return Response.json({ error: "unauthorized" }, { status: 401 });
  }
  let pruned: number | null = null;
  try {
    pruned = (await prune(await getDb(), getBlob(), new Date())).deleted;
  } catch (e) {
    console.error("replay prune failed:", e); // the kick still goes out
  }
  const kickSecret = process.env.KICK_SECRET;
  if (kickSecret) after(() => kickFrom(req.url, kickSecret));
  return Response.json({ pruned, kicked: Boolean(kickSecret) });
}
