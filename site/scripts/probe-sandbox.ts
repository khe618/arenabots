/**
 * Hostile probe of the real ladder sandbox. Submits packages/arenabots/tests/bots/probe as a check
 * item through the production sandboxDriver (RUNNER_SNAPSHOT_ID, deny-all network, --isolate), so
 * the probe runs as a sandbox user with the ladder's rlimits. The probe prints one
 * `PROBE <name> BLOCKED|OPEN` line per escape attempt and then fails on purpose, which makes the
 * check return its log tail. Exits non-zero unless every expected probe ran and said BLOCKED.
 * Touches no database. Costs one sandbox creation.
 *
 *   RUNNER_SNAPSHOT_ID=snap_... [VERCEL_TOKEN=... VERCEL_TEAM_ID=... VERCEL_PROJECT_ID=...] \
 *     npx tsx scripts/probe-sandbox.ts
 *   (without the VERCEL_* trio the SDK uses VERCEL_OIDC_TOKEN, e.g. --env-file=.env.local)
 */
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { siteRoot } from "@/lib/db/site-root";
import { envs } from "@/lib/envs";
import { repoVenvPython } from "@/lib/runner/local";
import { sandboxDriver } from "@/lib/runner/sandbox";

const EXPECTED = [
  "tcp_1.1.1.1_443",
  "dns_example.com",
  "read_job_json",
  "list_job_work",
  "list_job_bots",
  "write_job_x",
  "write_runner_install",
  "read_proc1_environ",
  "fork_200",
  "alloc_3gib",
];

function zipProbe(): Uint8Array {
  const src = path.join(siteRoot(), "..", "packages", "arenabots", "tests", "bots", "probe");
  const out = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "arenabots-probe-")), "probe.zip");
  execFileSync(repoVenvPython(), [
    "-c",
    [
      "import os, sys, zipfile",
      "src, out = sys.argv[1], sys.argv[2]",
      "with zipfile.ZipFile(out, 'w', zipfile.ZIP_DEFLATED) as z:",
      "    z.write(os.path.join(src, 'agent.py'), 'agent.py')",
    ].join("\n"),
    src,
    out,
  ]);
  return new Uint8Array(fs.readFileSync(out));
}

async function main() {
  const e = envs()[0];
  const id = randomUUID();
  const job = { env: e.name, env_version: e.version, time_box_s: 60, items: [{ id, kind: "check", bot: "bots/probe.zip" }] };
  const files = new Map<string, Uint8Array>([
    ["job.json", new TextEncoder().encode(JSON.stringify(job))],
    ["bots/probe.zip", zipProbe()],
  ]);
  const out = await sandboxDriver().run(files, 60);
  const item = ((out.results as { items: unknown[] }).items as { id: string; status: string; report?: { log_tail?: string[] | null } }[]).find(
    (i) => i.id === id,
  );
  if (!item || item.status !== "done") throw new Error(`check item did not run: ${JSON.stringify(item)}`);
  const tail = item.report?.log_tail ?? [];
  console.log(tail.join("\n"));
  const seen = new Map<string, string>();
  for (const line of tail) {
    const m = /^PROBE (\S+) (BLOCKED|OPEN)\b/.exec(line);
    if (m) seen.set(m[1], m[2]);
  }
  const bad = EXPECTED.filter((n) => seen.get(n) !== "BLOCKED");
  console.log(`sandbox ${out.sandboxId}: cpuMs ${out.cpuMs}`);
  if (bad.length) {
    console.error(`FAIL: not BLOCKED: ${bad.map((n) => `${n}=${seen.get(n) ?? "missing"}`).join(", ")}`);
    process.exit(1);
  }
  console.log(`PASS: all ${EXPECTED.length} probes BLOCKED`);
}

main().then(
  () => process.exit(0),
  (e) => {
    console.error(e);
    process.exit(1);
  },
);
