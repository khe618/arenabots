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

/**
 * The harness refused the job because the runner install has another env version than the site
 * (harness exit 3): the runner snapshot is stale. The runner releases the jobs uncharged and stops.
 */
export class StaleSnapshotError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "StaleSnapshotError";
  }
}

/** ladder_job exit codes (arenabots/ladder_job.py). */
export const HARNESS_EXIT = {
  /** Planned for an env version the install does not have; no results.json. */
  envMismatch: 3,
  /** A bot process could not be cleared, so the job stopped early; results.json was written (rest `skipped`). */
  unsafe: 4,
} as const;

/** vCPUs per sandbox: what the sandbox driver requests and what a run's CPU reservation assumes. */
export const SANDBOX_VCPUS = 4;

/** Sandbox creation refused for quota: the runner marks the month spent. */
export class QuotaError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "QuotaError";
  }
}

/**
 * Hard ceiling on one driver call: under the kick function's maxDuration (300 s), and so also under
 * the stale-run window (STALE_MINUTES). runOnce gives later env calls only the remaining play box,
 * so a whole run's driver time stays within this ceiling too.
 */
export const DRIVER_MAX_MS = 270_000;
/** Slack after the play box for the series in progress when the box runs out. */
const SLACK_MS = 90_000;

/** Process / sandbox timeout for a play box: the box plus slack, capped at DRIVER_MAX_MS (180 s -> 270 s). */
export function driverTimeoutMs(timeBoxS: number): number {
  return Math.min(DRIVER_MAX_MS, timeBoxS * 1000 + SLACK_MS);
}
