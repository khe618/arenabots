import { driverTimeoutMs, HARNESS_EXIT, QuotaError, SANDBOX_VCPUS, StaleSnapshotError, withCpu, type Driver } from "./driver";

export { SANDBOX_VCPUS };

/** The subset of `Sandbox.create` params the driver sends (@vercel/sandbox 5.2). */
export type SandboxCreateParams = {
  source: { type: "snapshot"; snapshotId: string };
  networkPolicy: "deny-all";
  resources: { vcpus: number };
  /** No filesystem restore between sessions: every run starts from the snapshot. */
  persistent: false;
  /** ms before the sandbox auto-terminates. */
  timeout: number;
  signal?: AbortSignal;
};

/** The subset of the SDK's `Sandbox` the driver uses; tests inject a fake. */
export interface SandboxHandle {
  readonly name: string;
  writeFiles(files: { path: string; content: Uint8Array; mode?: number }[], opts?: { signal?: AbortSignal }): Promise<void>;
  runCommand(p: { cmd: string; args?: string[]; sudo?: boolean; signal?: AbortSignal }): Promise<{
    exitCode: number | null;
    stdout(): Promise<string>;
    stderr(): Promise<string>;
  }>;
  stop(opts?: { signal?: AbortSignal }): Promise<{ activeCpuDurationMs?: number }>;
  /** The sandbox record's cumulative active CPU (ms), read after stop when the stop response has none. */
  getCpu?(): Promise<number | undefined>;
}

export type CreateSandbox = (params: SandboxCreateParams) => Promise<SandboxHandle>;

/** Sandbox lifetime past the play box: covers startup, the series in flight, and reading back. */
const SANDBOX_SLACK_MS = 90_000;
/** CPU charged per wall-clock ms when the stop response carries no CPU figure (referee + 2 bots). */
const CPU_PER_WALL = 3;
const STDERR_TAIL = 4000;
const STOP_TIMEOUT_MS = 15_000;
/** How long the post-stop CPU lookup (Sandbox.get) may take before the wall-clock estimate is used. */
const CPU_LOOKUP_TIMEOUT_MS = 10_000;
const STAGING = "/tmp/job-in";

/** Root of the runner install in the snapshot (world-readable; built by scripts/build-runner-snapshot.ts). */
export const SANDBOX_RUNNER_DIR = "/opt/arenabots";
/**
 * The CPython 3.12 venv interpreter the snapshot builder installs into and the driver runs the
 * harness with. Bot processes inherit it: bot_proc spawns `sys.executable -m arenabots.bot_host`.
 */
export const SANDBOX_PYTHON = `${SANDBOX_RUNNER_DIR}/venv/bin/python`;

export const HARNESS_ARGS =["-m", "arenabots.ladder_job", "/job", "--isolate"];

/**
 * Root-owned /job (R4): 0755 dir, job.json 0600, bot zips root-only. The HTTP file API writes as
 * the sandbox's default user, so files are staged in /tmp and moved into place as root.
 */
const PREP_SCRIPT = [
  "set -eu",
  "rm -rf /job",
  `mv ${STAGING} /job`,
  "chown -R root:root /job",
  "chmod 0755 /job",
  "chmod 0600 /job/job.json",
  "if [ -d /job/bots ]; then chmod 0700 /job/bots; find /job/bots -type f -exec chmod 0600 {} +; fi",
].join("\n");

/** Prints {relpath: base64} for results.json and replays/* (root-only after --isolate). */
const COLLECT_SCRIPT = [
  "import base64, json, os, sys",
  "d = sys.argv[1]",
  "out = {}",
  "def add(rel):",
  "    with open(os.path.join(d, rel), 'rb') as f: out[rel] = base64.b64encode(f.read()).decode()",
  "if os.path.isfile(os.path.join(d, 'results.json')): add('results.json')",
  "r = os.path.join(d, 'replays')",
  "if os.path.isdir(r):",
  "    for n in sorted(os.listdir(r)):",
  "        if os.path.isfile(os.path.join(r, n)): add('replays/' + n)",
  "sys.stdout.write(json.dumps(out))",
].join("\n");

function statusOf(e: unknown): number | undefined {
  const r = (e as { response?: { status?: unknown } } | null)?.response;
  return typeof r?.status === "number" ? r.status : undefined;
}

/**
 * True when sandbox creation was refused for the account's quota / usage limit (the runner then
 * marks the month spent): 402, or quota / usage-limit / billing wording. Rate limits, concurrency
 * limits and other "exceeds" errors are transient and do not count. Unverified against the live API: see the Task 11 report.
 */
export function isQuotaError(e: unknown): boolean {
  if (!(e instanceof Error)) return false;
  const status = statusOf(e);
  const json = (e as { json?: unknown }).json;
  const text = `${e.message} ${json ? JSON.stringify(json) : ""} ${(e as { text?: unknown }).text ?? ""}`.toLowerCase();
  if (status === undefined) return false;
  if (status === 402) return true;
  // Fail toward transient: only explicit quota / usage-limit / billing wording marks the month spent.
  if (/concurren|rate limit/.test(text)) return false;
  return /quota|usage limit|billing/.test(text);
}

async function realCreate(params: SandboxCreateParams): Promise<SandboxHandle> {
  const { Sandbox } = await import("@vercel/sandbox");
  const sbx = await Sandbox.create(params);
  return {
    get name() {
      return sbx.name;
    },
    writeFiles: (files, o) => sbx.writeFiles(files, o),
    runCommand: (p) => sbx.runCommand(p),
    stop: (o) => sbx.stop(o),
    getCpu: async () => (await Sandbox.get({ name: sbx.name, resume: false, signal: AbortSignal.timeout(CPU_LOOKUP_TIMEOUT_MS) })).totalActiveCpuDurationMs,
  };
}

/**
 * Production driver: one Vercel Sandbox per call, restored from RUNNER_SNAPSHOT_ID, no network,
 * 4 vCPUs. Runs the harness as root with `--isolate`; always stops the sandbox. Logs phase timings.
 */
export function sandboxDriver(
  opts: {
    create?: CreateSandbox;
    snapshotId?: string;
    log?: (line: string) => void;
    clock?: () => number;
    /** Overrides driverTimeoutMs(timeBoxS) (tests). */
    timeoutMs?: number;
    /** Overrides CPU_LOOKUP_TIMEOUT_MS (tests). */
    cpuLookupMs?: number;
  } = {},
): Driver {
  const create = opts.create ?? realCreate;
  const log = opts.log ?? ((l: string) => console.log(l));
  const clock = opts.clock ?? Date.now;
  const cpuLookupMs = opts.cpuLookupMs ?? CPU_LOOKUP_TIMEOUT_MS;
  return {
    async run(files, timeBoxS) {
      const snapshotId = opts.snapshotId ?? process.env.RUNNER_SNAPSHOT_ID;
      if (!snapshotId) throw withCpu(new Error("RUNNER_SNAPSHOT_ID is not set"), 0);
      const limitMs = opts.timeoutMs ?? driverTimeoutMs(timeBoxS);
      const abort = new AbortController();
      const timer = setTimeout(() => abort.abort(new Error(`sandbox run timed out after ${limitMs} ms`)), limitMs);
      const signal = abort.signal;
      const t: Record<string, number> = {};
      const t0 = clock();
      let lap = t0;
      const mark = (k: string) => {
        const n = clock();
        t[k] = n - lap;
        lap = n;
      };
      let sbx: SandboxHandle | null = null;
      let stopped: { activeCpuDurationMs?: number } | null = null;
      const stop = async () => {
        if (!sbx || stopped) return;
        const s = sbx;
        sbx = null;
        try {
          stopped = await s.stop({ signal: AbortSignal.timeout(STOP_TIMEOUT_MS) });
        } catch (e) {
          console.error(`sandbox ${s.name} stop failed:`, e);
        }
      };
      // Rejects as soon as the overall timer fires, even if an SDK call ignores the signal.
      const timed = <T>(p: Promise<T>): Promise<T> =>
        Promise.race([
          p,
          new Promise<never>((_, reject) => {
            if (signal.aborted) reject(signal.reason);
            signal.addEventListener("abort", () => reject(signal.reason), { once: true });
          }),
        ]);
      let name: string | null = null;
      let createP: Promise<SandboxHandle> | null = null;
      let handle: SandboxHandle | null = null;
      /** Creation itself failed (not timed out): no sandbox exists, so no CPU was used. */
      let noSandbox = false;
      // The CPU this call used: the stop response, else the sandbox record (bounded lookup), else wall x 3.
      const measureCpu = async (): Promise<{ cpuMs: number; reported: boolean }> => {
        let reported = (stopped as { activeCpuDurationMs?: number } | null)?.activeCpuDurationMs;
        if (!(typeof reported === "number" && reported > 0) && handle?.getCpu) {
          // Bounded: a hung lookup falls back to the wall-clock estimate rather than hold the run.
          let timer2: ReturnType<typeof setTimeout> | undefined;
          try {
            reported = await Promise.race([
              handle.getCpu(),
              new Promise<never>((_, reject) => {
                timer2 = setTimeout(() => reject(new Error(`timed out after ${cpuLookupMs} ms`)), cpuLookupMs);
              }),
            ]);
          } catch (e) {
            reported = undefined;
            console.error(`sandbox ${name} CPU lookup failed:`, e);
          } finally {
            clearTimeout(timer2);
          }
        }
        const ok = typeof reported === "number" && reported > 0;
        return { cpuMs: ok ? Math.round(reported!) : Math.round((clock() - t0) * CPU_PER_WALL), reported: ok };
      };
      try {
        try {
          createP = create({
              source: { type: "snapshot", snapshotId },
              networkPolicy: "deny-all",
              resources: { vcpus: SANDBOX_VCPUS },
              persistent: false,
              timeout: timeBoxS * 1000 + SANDBOX_SLACK_MS,
              signal,
            });
          sbx = await timed(createP);
        } catch (e) {
          // Timed out while creation was pending: stop the sandbox if it appears later.
          if (!sbx && createP) createP.then((s) => s.stop().catch(() => {}), () => {});
          noSandbox = !(signal.aborted && e === signal.reason);
          if (isQuotaError(e)) throw new QuotaError(`sandbox creation refused: ${(e as Error).message}`);
          throw e;
        }
        name = sbx.name;
        handle = sbx;
        mark("createMs");

        await timed(
          sbx.writeFiles(
            [...files].map(([rel, content]) => {
              if (rel.startsWith("/") || rel.split("/").includes("..")) throw new Error(`bad job file path: ${rel}`);
              return { path: `${STAGING}/${rel}`, content, mode: 0o600 };
            }),
            { signal },
          ),
        );
        const prep = await timed(sbx.runCommand({ cmd: "sh", args: ["-c", PREP_SCRIPT], sudo: true, signal }));
        if (prep.exitCode !== 0) throw new Error(`job setup exited with ${prep.exitCode}: ${(await prep.stderr()).slice(-STDERR_TAIL).trim()}`);
        mark("writeMs");

        const run = await timed(sbx.runCommand({ cmd: SANDBOX_PYTHON, args: HARNESS_ARGS, sudo: true, signal }));
        mark("runMs");
        if (run.exitCode === HARNESS_EXIT.envMismatch) {
          throw new StaleSnapshotError(`ladder job refused the job: ${(await run.stderr()).slice(-STDERR_TAIL).trim()}`);
        }
        if (run.exitCode === HARNESS_EXIT.unsafe) {
          // results.json is still there: the items after the failure are `skipped`.
          console.error(`sandbox ${name}: ladder job stopped early: ${(await run.stderr()).slice(-STDERR_TAIL).trim()}`);
        } else if (run.exitCode !== 0) {
          throw new Error(`ladder job exited with ${run.exitCode}: ${(await run.stderr()).slice(-STDERR_TAIL).trim()}`);
        }

        const col = await timed(sbx.runCommand({ cmd: SANDBOX_PYTHON, args: ["-c", COLLECT_SCRIPT, "/job"], sudo: true, signal }));
        if (col.exitCode !== 0) throw new Error(`reading results exited with ${col.exitCode}: ${(await col.stderr()).slice(-STDERR_TAIL).trim()}`);
        const collected = JSON.parse(await col.stdout()) as Record<string, string>;
        if (!collected["results.json"]) throw new Error("harness wrote no results.json");
        const results = JSON.parse(Buffer.from(collected["results.json"], "base64").toString("utf8"));
        const replays = new Map<string, Uint8Array>();
        for (const [rel, data] of Object.entries(collected)) {
          if (rel.startsWith("replays/")) replays.set(rel, new Uint8Array(Buffer.from(data, "base64")));
        }
        mark("readMs");

        await stop();
        mark("stopMs");
        const { cpuMs, reported } = await measureCpu();
        log(`sandbox ${name} timings ${JSON.stringify({ ...t, totalMs: clock() - t0, cpuMs, cpuReported: reported })}`);
        return { results, replays, cpuMs, sandboxId: name };
      } catch (e) {
        // Tell the runner what the failed call used, so it trues up instead of keeping the ceiling.
        await stop();
        const cpuMs = noSandbox ? 0 : (await measureCpu()).cpuMs;
        log(`sandbox ${name ?? "(not created)"} failed timings ${JSON.stringify({ ...t, totalMs: clock() - t0, cpuMs })}`);
        throw withCpu(e, cpuMs);
      } finally {
        clearTimeout(timer);
        await stop();
      }
    },
  };
}
