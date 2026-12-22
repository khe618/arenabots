import { describe, expect, it, vi } from "vitest";
import { cpuOf, QuotaError, StaleSnapshotError } from "@/lib/runner/driver";
import { HARNESS_ARGS, SANDBOX_PYTHON, isQuotaError, sandboxDriver, type CreateSandbox, type SandboxCreateParams, type SandboxHandle } from "@/lib/runner/sandbox";

type Cmd = { cmd: string; args?: string[]; sudo?: boolean };

const RESULTS = { elapsed_s: 1, items: [] };

function b64(s: string | Uint8Array) {
  return Buffer.from(typeof s === "string" ? Buffer.from(s) : s).toString("base64");
}

function fakeSdk(opts: {
  harnessExit?: number;
  harnessStderr?: string;
  harnessHangs?: boolean;
  createError?: unknown;
  createDelayMs?: number;
  getCpu?: number;
  getCpuHangs?: boolean;
  cpu?: number | undefined;
  collected?: Record<string, string>;
} = {}) {
  const calls: { created?: SandboxCreateParams; writes: { path: string; content: Uint8Array; mode?: number }[]; cmds: Cmd[]; stopped: number } = { writes: [], cmds: [], stopped: 0 };
  const done = (exitCode: number, stdout = "", stderr = "") => ({ exitCode, stdout: async () => stdout, stderr: async () => stderr });
  const create: CreateSandbox = async (params) => {
    calls.created = params;
    if (opts.createDelayMs) await new Promise((r) => setTimeout(r, opts.createDelayMs));
    if (opts.createError) throw opts.createError;
    const handle: SandboxHandle = {
      name: "sbx_test",
      async writeFiles(files) {
        calls.writes.push(...files.map((f) => ({ path: f.path, content: f.content as Uint8Array, mode: f.mode })));
      },
      async runCommand(p) {
        calls.cmds.push({ cmd: p.cmd, args: p.args, sudo: p.sudo });
        if (p.cmd === SANDBOX_PYTHON && p.args?.[0] === "-m") {
          if (opts.harnessHangs) {
            await new Promise((_, reject) => p.signal?.addEventListener("abort", () => reject(new Error("aborted"))));
          }
          return done(opts.harnessExit ?? 0, "", opts.harnessStderr ?? "");
        }
        if (p.cmd === SANDBOX_PYTHON && p.args?.[0] === "-c") {
          const files = opts.collected ?? { "results.json": b64(JSON.stringify(RESULTS)), "replays/i1_1.json.gz": b64(new Uint8Array([31, 139, 8])) };
          return done(0, JSON.stringify(files));
        }
        return done(0);
      },
      async getCpu() {
        if (opts.getCpuHangs) await new Promise(() => {});
        return opts.getCpu;
      },
      async stop() {
        calls.stopped++;
        return "cpu" in opts ? { activeCpuDurationMs: opts.cpu } : { activeCpuDurationMs: 4321 };
      },
    };
    return handle;
  };
  return { create, calls };
}

const files = () =>
  new Map<string, Uint8Array>([
    ["job.json", new TextEncoder().encode('{"items":[]}')],
    ["bots/v1.zip", new Uint8Array([80, 75, 3, 4])],
  ]);

describe("sandboxDriver", () => {
  it("creates a no-network 4 vCPU sandbox from the snapshot with timeout = box + 90 s", async () => {
    const { create, calls } = fakeSdk();
    await sandboxDriver({ create, snapshotId: "snap_1", log: () => {} }).run(files(), 180);
    expect(calls.created).toMatchObject({
      source: { type: "snapshot", snapshotId: "snap_1" },
      networkPolicy: "deny-all",
      resources: { vcpus: 4 },
      persistent: false,
      timeout: 270_000,
    });
  });

  it("writes the job, locks it down as root, runs the harness with sudo and returns its outputs", async () => {
    const { create, calls } = fakeSdk();
    const out = await sandboxDriver({ create, snapshotId: "snap_1", log: () => {} }).run(files(), 120);
    const job = calls.writes.find((w) => w.path.endsWith("/job.json"))!;
    expect(job.mode).toBe(0o600);
    expect(calls.writes.map((w) => w.path).sort()).toEqual(["/tmp/job-in/bots/v1.zip", "/tmp/job-in/job.json"]);
    expect(calls.cmds.every((c) => c.sudo)).toBe(true);
    const prep = calls.cmds[0];
    expect(prep.cmd).toBe("sh");
    const script = prep.args!.join(" ");
    for (const part of ["mv /tmp/job-in /job", "chown -R root:root /job", "chmod 0755 /job", "chmod 0600 /job/job.json"]) expect(script).toContain(part);
    expect(calls.cmds[1]).toEqual({ cmd: "/opt/arenabots/venv/bin/python", args: ["-m", "arenabots.ladder_job", "/job", "--isolate"], sudo: true });
    expect(HARNESS_ARGS).toEqual(["-m", "arenabots.ladder_job", "/job", "--isolate"]);
    expect(out.results).toEqual(RESULTS);
    expect([...out.replays.keys()]).toEqual(["replays/i1_1.json.gz"]);
    expect([...out.replays.get("replays/i1_1.json.gz")!]).toEqual([31, 139, 8]);
    expect(out.cpuMs).toBe(4321);
    expect(out.sandboxId).toBe("sbx_test");
    expect(calls.stopped).toBe(1);
  });

  it("logs phase timings", async () => {
    const lines: string[] = [];
    const { create } = fakeSdk();
    await sandboxDriver({ create, snapshotId: "s", log: (l) => lines.push(l) }).run(files(), 60);
    const line = lines.find((l) => l.includes("timings"))!;
    const t = JSON.parse(line.slice(line.indexOf("{")));
    for (const k of ["createMs", "writeMs", "runMs", "readMs", "stopMs"]) expect(typeof t[k]).toBe("number");
  });

  it("estimates CPU from wall time when the stop response has no CPU figure", async () => {
    const { create } = fakeSdk({ cpu: undefined });
    let now = 0;
    const clock = () => (now += 1000);
    const out = await sandboxDriver({ create, snapshotId: "s", log: () => {}, clock }).run(files(), 60);
    expect(out.cpuMs).toBeGreaterThan(0);
    expect(out.cpuMs % 3).toBe(0);
  });

  it("falls back to the sandbox record's CPU figure after stop", async () => {
    const { create } = fakeSdk({ cpu: undefined, getCpu: 777 });
    const out = await sandboxDriver({ create, snapshotId: "s", log: () => {} }).run(files(), 60);
    expect(out.cpuMs).toBe(777);
  });

  it("falls back to wall time x 3 when the CPU lookup hangs", async () => {
    const { create } = fakeSdk({ cpu: undefined, getCpuHangs: true });
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    let now = 0;
    const clock = () => (now += 1000);
    const out = await sandboxDriver({ create, snapshotId: "s", log: () => {}, clock, cpuLookupMs: 20 }).run(files(), 60);
    expect(out.cpuMs).toBeGreaterThan(0);
    expect(out.cpuMs % 3).toBe(0);
    expect(err.mock.calls.some((c) => String(c[0]).includes("CPU lookup failed"))).toBe(true);
    err.mockRestore();
  });

  it("surfaces an env-version refusal (exit 3) as StaleSnapshotError", async () => {
    const { create, calls } = fakeSdk({ harnessExit: 3, harnessStderr: "ladder job refused: env_version mismatch" });
    await expect(sandboxDriver({ create, snapshotId: "s", log: () => {} }).run(files(), 60)).rejects.toBeInstanceOf(StaleSnapshotError);
    expect(calls.stopped).toBe(1);
  });

  it("attaches the measured CPU to a failure after the sandbox existed", async () => {
    const { create } = fakeSdk({ harnessExit: 3, harnessStderr: "env_version mismatch" });
    const e = await sandboxDriver({ create, snapshotId: "s", log: () => {} }).run(files(), 60).catch((x) => x);
    expect(e).toBeInstanceOf(StaleSnapshotError);
    expect(cpuOf(e)).toBe(4321);
    const hung = fakeSdk({ harnessHangs: true, cpu: undefined });
    let now = 0;
    const e2 = await sandboxDriver({ create: hung.create, snapshotId: "s", log: () => {}, timeoutMs: 30, clock: () => (now += 1000) }).run(files(), 60).catch((x) => x);
    expect(cpuOf(e2)! % 3).toBe(0);
    expect(cpuOf(e2)).toBeGreaterThan(0);
  });

  it("attaches 0 CPU when sandbox creation failed (quota or not)", async () => {
    for (const createError of [new Error("boom"), Object.assign(new Error("quota exceeded"), { response: { status: 402 } })]) {
      const { create } = fakeSdk({ createError });
      const e = await sandboxDriver({ create, snapshotId: "s", log: () => {} }).run(files(), 60).catch((x) => x);
      expect(cpuOf(e)).toBe(0);
    }
  });

  it("still reads results.json after an unsafe-sandbox stop (exit 4)", async () => {
    const { create } = fakeSdk({ harnessExit: 4, harnessStderr: "sandbox unsafe" });
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    const out = await sandboxDriver({ create, snapshotId: "s", log: () => {} }).run(files(), 60);
    expect(out.results).toEqual(RESULTS);
    err.mockRestore();
  });

  it("stops a sandbox whose creation finishes after the driver timed out", async () => {
    const { create, calls } = fakeSdk({ createDelayMs: 80 });
    await expect(sandboxDriver({ create, snapshotId: "s", log: () => {}, timeoutMs: 20 }).run(files(), 60)).rejects.toThrow(/timed out/);
    expect(calls.stopped).toBe(0);
    await new Promise((r) => setTimeout(r, 150));
    expect(calls.stopped).toBe(1);
  });

  it("stops the sandbox and throws with the stderr tail when the harness fails", async () => {
    const { create, calls } = fakeSdk({ harnessExit: 1, harnessStderr: "ladder job failed: boom" });
    await expect(sandboxDriver({ create, snapshotId: "s", log: () => {} }).run(files(), 60)).rejects.toThrow(/exited with 1.*boom/);
    expect(calls.stopped).toBe(1);
  });

  it("aborts a hung harness at the driver timeout and still stops", async () => {
    const { create, calls } = fakeSdk({ harnessHangs: true });
    await expect(sandboxDriver({ create, snapshotId: "s", log: () => {}, timeoutMs: 50 }).run(files(), 60)).rejects.toThrow(/timed out/);
    expect(calls.stopped).toBe(1);
  });

  it("throws when results.json is missing", async () => {
    const { create, calls } = fakeSdk({ collected: {} });
    await expect(sandboxDriver({ create, snapshotId: "s", log: () => {} }).run(files(), 60)).rejects.toThrow(/results\.json/);
    expect(calls.stopped).toBe(1);
  });

  it("maps quota errors from creation to QuotaError", async () => {
    const quota = Object.assign(new Error("Status code 402 is not ok"), { response: { status: 402 } });
    const { create } = fakeSdk({ createError: quota });
    await expect(sandboxDriver({ create, snapshotId: "s", log: () => {} }).run(files(), 60)).rejects.toBeInstanceOf(QuotaError);
  });

  it("passes other creation errors through unchanged", async () => {
    const err = new Error("Status code 500 is not ok");
    const { create } = fakeSdk({ createError: err });
    await expect(sandboxDriver({ create, snapshotId: "s", log: () => {} }).run(files(), 60)).rejects.toBe(err);
  });

  it("refuses to run without a snapshot id", async () => {
    const { create } = fakeSdk();
    await expect(sandboxDriver({ create, snapshotId: "", log: () => {} }).run(files(), 60)).rejects.toThrow(/RUNNER_SNAPSHOT_ID/);
  });
});

describe("isQuotaError", () => {
  const api = (status: number, message: string) => Object.assign(new Error(message), { response: { status } });
  it("recognises payment-required and quota / usage-limit messages", () => {
    expect(isQuotaError(api(402, "Status code 402 is not ok"))).toBe(true);
    expect(isQuotaError(api(403, "Status code 403 is not ok: Sandbox usage limit reached"))).toBe(true);
    expect(isQuotaError(api(403, "Status code 403 is not ok: billing required"))).toBe(true);
    expect(isQuotaError(api(429, "Status code 429 is not ok: monthly quota exceeded"))).toBe(true);
  });
  it("does not treat rate limits, concurrency limits or other failures as quota", () => {
    expect(isQuotaError(api(429, "Status code 429 is not ok"))).toBe(false);
    expect(isQuotaError(api(429, "Status code 429 is not ok: concurrent sandbox limit exceeded"))).toBe(false);
    expect(isQuotaError(api(500, "Status code 500 is not ok"))).toBe(false);
    expect(isQuotaError(api(429, "Status code 429 is not ok: rate limit exceeded"))).toBe(false);
    expect(isQuotaError(api(400, "Status code 400 is not ok: vcpus exceeds plan maximum"))).toBe(false);
    expect(isQuotaError(api(403, "Status code 403 is not ok: spend"))).toBe(false);
    expect(isQuotaError(new Error("network down"))).toBe(false);
    expect(isQuotaError("x")).toBe(false);
  });
});
