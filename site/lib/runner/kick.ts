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
