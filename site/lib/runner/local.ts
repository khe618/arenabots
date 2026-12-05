import { spawn } from "node:child_process";
import fs from "node:fs/promises";
import { existsSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { siteRoot } from "@/lib/db/site-root";
import { driverTimeoutMs, HARNESS_EXIT, StaleSnapshotError, withCpu, type Driver } from "./driver";

/** CPU charged per wall-clock ms: the referee and both bots run at once. */
const CPU_PER_WALL = 3;
const STDERR_TAIL = 4000;

/** The repo venv's Python (`<repo>/.venv/Scripts/python.exe` on Windows, `.venv/bin/python` elsewhere). */
export function repoVenvPython(): string {
  const venv = path.join(siteRoot(), "..", ".venv");
  return process.platform === "win32" ? path.join(venv, "Scripts", "python.exe") : path.join(venv, "bin", "python");
}

/**
 * Development / test driver: runs `<python> -m arenabots.ladder_job <dir>` as a local subprocess
 * with no isolation. CPU is estimated as wall time x 3.
 */
export function localDriver(pythonExe: string): Driver {
  return {
    async run(files, timeBoxS) {
      if (!existsSync(pythonExe)) throw new Error(`python not found: ${pythonExe}`);
      const dir = await fs.mkdtemp(path.join(os.tmpdir(), "arenabots-job-"));
      try {
        for (const [rel, data] of files) {
          const target = path.join(dir, rel);
          if (!target.startsWith(dir + path.sep)) throw new Error(`bad job file path: ${rel}`);
          await fs.mkdir(path.dirname(target), { recursive: true });
          await fs.writeFile(target, data, { mode: 0o600 });
        }
        const t0 = Date.now();
        try {
          await runPython(pythonExe, ["-m", "arenabots.ladder_job", dir], driverTimeoutMs(timeBoxS));
        } catch (e) {
          throw withCpu(e, (Date.now() - t0) * CPU_PER_WALL);
        }
        const wallMs = Date.now() - t0;
        const results = JSON.parse(await fs.readFile(path.join(dir, "results.json"), "utf8"));
        const replays = new Map<string, Uint8Array>();
        const rdir = path.join(dir, "replays");
        if (existsSync(rdir)) {
          for (const name of await fs.readdir(rdir)) {
            replays.set(`replays/${name}`, new Uint8Array(await fs.readFile(path.join(rdir, name))));
          }
        }
        return { results, replays, cpuMs: Math.round(wallMs * CPU_PER_WALL), sandboxId: null };
      } finally {
        await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
      }
    },
  };
}

function runPython(exe: string, args: string[], timeoutMs: number): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn(exe, args, { stdio: ["ignore", "ignore", "pipe"], windowsHide: true });
    let stderr = "";
    child.stderr.on("data", (d: Buffer) => {
      stderr = (stderr + d.toString("utf8")).slice(-STDERR_TAIL);
    });
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      reject(new Error(`ladder job timed out after ${timeoutMs} ms`));
    }, timeoutMs);
    child.on("error", (e) => {
      clearTimeout(timer);
      reject(e);
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      if (code === 0) resolve();
      else if (code === HARNESS_EXIT.envMismatch) reject(new StaleSnapshotError(`ladder job refused the job: ${stderr.trim()}`));
      else if (code === HARNESS_EXIT.unsafe) {
        console.error(`ladder job stopped early: ${stderr.trim()}`);
        resolve(); // results.json was written
      } else reject(new Error(`ladder job exited with ${code}: ${stderr.trim()}`));
    });
  });
}
