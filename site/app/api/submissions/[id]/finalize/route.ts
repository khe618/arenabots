import { after } from "next/server";
import { getDb } from "@/lib/db";
import { getBlob } from "@/lib/blob";
import { handleFinalize } from "@/lib/submissions";

export const dynamic = "force-dynamic";

export async function POST(req: Request, ctx: { params: Promise<{ id: string }> }) {
  const { id } = await ctx.params;
  const res = await handleFinalize(await getDb(), getBlob(), req, id);
  const secret = process.env.KICK_SECRET;
  if (res.ok && secret) {
    after(async () => {
      try {
        await fetch(new URL("/api/runner/kick", req.url), { method: "POST", headers: { "x-kick-secret": secret } });
      } catch {
        // best effort
      }
    });
  }
  return res;
}
