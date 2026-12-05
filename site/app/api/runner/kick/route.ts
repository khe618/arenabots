import { timingSafeEqual } from "node:crypto";
import { after } from "next/server";
import { getDb } from "@/lib/db";
import { getBlob } from "@/lib/blob";
import type { Driver } from "@/lib/runner/driver";
import { localDriver, repoVenvPython } from "@/lib/runner/local";
import { runOnce } from "@/lib/runner/run";

export const dynamic = "force-dynamic";
export const maxDuration = 300;

function secretOk(got: string | null, want: string | undefined): boolean {
  if (!want || !got) return false;
  const a = Buffer.from(got);
  const b = Buffer.from(want);
  return a.length === b.length && timingSafeEqual(a, b);
}

/** `RUNNER_DRIVER=local` runs the harness as a local subprocess; the sandbox driver arrives in Task 11. */
function driverFromEnv(): Driver | null {
  if (process.env.RUNNER_DRIVER === "local") return localDriver(process.env.RUNNER_PYTHON || repoVenvPython());
  return null;
}

export async function POST(req: Request) {
  const secret = process.env.KICK_SECRET;
  if (!secretOk(req.headers.get("x-kick-secret"), secret)) {
    return Response.json({ error: "unauthorized" }, { status: 401 });
  }
  const driver = driverFromEnv();
  if (!driver) return Response.json({ error: "no runner driver configured" }, { status: 503 });
  const result = await runOnce(await getDb(), getBlob(), driver, new Date());
  if (result.more) {
    after(async () => {
      try {
        // Only make sure the next kick is received; it keeps running server-side after we hang up.
        await fetch(new URL("/api/runner/kick", req.url), {
          method: "POST",
          headers: { "x-kick-secret": secret! },
          signal: AbortSignal.timeout(5000),
        });
      } catch {
        // best effort; the heartbeat kicks again
      }
    });
  }
  return Response.json(result);
}
