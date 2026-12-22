import { getBlob } from "@/lib/blob";
import { getDb } from "@/lib/db";
import { serveReplay } from "@/lib/replays";

export const dynamic = "force-dynamic";

export async function GET(_req: Request, ctx: { params: Promise<{ matchId: string }> }) {
  const { matchId } = await ctx.params;
  return serveReplay(await getDb(), getBlob(), matchId);
}
