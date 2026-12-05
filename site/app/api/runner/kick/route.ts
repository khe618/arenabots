import { after } from "next/server";
import { getDb } from "@/lib/db";
import { getBlob } from "@/lib/blob";
import { driverFromEnv } from "@/lib/runner/from-env";
import { sendKick } from "@/lib/runner/kick";
import { runOnce } from "@/lib/runner/run";
import { secretOk } from "@/lib/secret";

export const dynamic = "force-dynamic";
export const maxDuration = 300;

export async function POST(req: Request) {
  const secret = process.env.KICK_SECRET;
  if (!secretOk(req.headers.get("x-kick-secret"), secret)) {
    return Response.json({ error: "unauthorized" }, { status: 401 });
  }
  const driver = driverFromEnv();
  if (!driver) return Response.json({ error: "no runner driver configured" }, { status: 503 });
  const result = await runOnce(await getDb(), getBlob(), driver, new Date());
  if (result.more) after(() => sendKick(req.url, secret!));
  return Response.json(result);
}
