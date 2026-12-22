import { spawn } from "node:child_process";
import { describe, expect, it } from "vitest";
import { killTree } from "@/lib/runner/local";

const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

describe("killTree", () => {
  it("kills the process and a child in its own session", async () => {
    // Parent spawns a detached (own session on POSIX) child, prints its pid, then idles.
    const script = `
      const { spawn } = require("node:child_process");
      const c = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { detached: true, stdio: "ignore" });
      console.log(c.pid);
      setInterval(() => {}, 1000);
    `;
    const parent = spawn(process.execPath, ["-e", script], { stdio: ["ignore", "pipe", "ignore"] });
    const childPid = await new Promise<number>((resolve) => parent.stdout.once("data", (d: Buffer) => resolve(Number(d.toString().trim()))));
    expect(alive(childPid)).toBe(true);
    killTree(parent.pid);
    for (let i = 0; i < 50 && (alive(childPid) || alive(parent.pid!)); i++) await new Promise((r) => setTimeout(r, 100));
    expect(alive(parent.pid!)).toBe(false);
    expect(alive(childPid)).toBe(false);
  }, 15_000);
});
