import { STALE_MINUTES } from "@/lib/queue";

export type DriverOutput = {
  /** Parsed results.json (validated by recordResults). */
  results: unknown;
  /** Replay files keyed by their path relative to /job (`replays/<itemId>_<k>.json.gz`). */
  replays: Map<string, Uint8Array>;
  cpuMs: number;
  sandboxId: string | null;
};

/**
 * Runs one ladder job. `files` are paths relative to /job (`job.json`, `bots/<versionId>.zip`).
 * Throws on any failure (including a non-zero harness exit); throws QuotaError when the sandbox
 * could not be created for quota reasons.
 */
export interface Driver {
  run(files: Map<string, Uint8Array>, timeBoxS: number): Promise<DriverOutput>;
}

/** Sandbox creation refused for quota: the runner marks the month spent. */
export class QuotaError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "QuotaError";
  }
}

/**
 * Hard ceiling on one driver call. It must stay below the stale-run window (STALE_MINUTES), or a
 * live run could be marked crashed and its jobs handed to another run.
 */
export const DRIVER_MAX_MS = (STALE_MINUTES - 1) * 60_000;

/** Process / sandbox timeout for a time box: the box plus slack for the last series, capped. */
export function driverTimeoutMs(timeBoxS: number): number {
  return Math.min(DRIVER_MAX_MS, (timeBoxS + 240) * 1000);
}
