import { secretOk } from "@/lib/secret";
import type { RunOnceResult } from "./run";

/** POSTs a kick without waiting for its run: it keeps going server-side after we hang up. */
export async function sendKick(base: string, secret: string): Promise<void> {
  try {
    await fetch(new URL("/api/runner/kick", base), {
      method: "POST",
      headers: { "x-kick-secret": secret },
      signal: AbortSignal.timeout(5000),
    });
  } catch {
    // best effort; the heartbeat kicks again
  }
}

export type KickDeps = {
  secret: string | undefined;
  hasDriver: boolean;
  /** Runs `fn` after the response is sent (next/server `after`). */
  schedule: (fn: () => Promise<void>) => void;
  run: () => Promise<RunOnceResult>;
  kick?: (base: string, secret: string) => Promise<void>;
};

/**
 * POST /api/runner/kick (R14): authenticate, answer 202 at once, and run one runner pass after the
 * response, chaining the next kick from there when queued work remains. Callers (the heartbeat,
 * the daily cron, a previous kick) never hold a request open for the run.
 */
export function handleKick(req: Request, deps: KickDeps): Response {
  const { secret } = deps;
  if (!secretOk(req.headers.get("x-kick-secret"), secret)) {
    return Response.json({ error: "unauthorized" }, { status: 401 });
  }
  if (!deps.hasDriver) return Response.json({ error: "no runner driver configured" }, { status: 503 });
  const kick = deps.kick ?? sendKick;
  deps.schedule(async () => {
    try {
      const result = await deps.run();
      if (result.error) console.error(`kick run failed: ${result.error}`);
      if (result.more) await kick(req.url, secret!);
    } catch (e) {
      console.error("kick run crashed:", e);
    }
  });
  return Response.json({ accepted: true }, { status: 202 });
}
