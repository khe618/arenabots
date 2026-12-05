import type { Driver } from "./driver";
import { localDriver, repoVenvPython } from "./local";
import { sandboxDriver } from "./sandbox";

export type NamedDriver = Driver & { kind: "local" | "sandbox" };

/**
 * `RUNNER_DRIVER=local` runs the harness as a local subprocess (development). Unset, the
 * production sandbox driver runs from RUNNER_SNAPSHOT_ID; null when neither is configured.
 */
export function driverFromEnv(): NamedDriver | null {
  const which = process.env.RUNNER_DRIVER;
  if (which === "local") return { kind: "local", ...localDriver(process.env.RUNNER_PYTHON || repoVenvPython()) };
  if (!which && process.env.RUNNER_SNAPSHOT_ID) return { kind: "sandbox", ...sandboxDriver() };
  return null;
}
