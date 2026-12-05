/**
 * Builds the ladder runner's Vercel Sandbox snapshot and prints its id (set it as RUNNER_SNAPSHOT_ID).
 *
 *   VERCEL_TOKEN=... VERCEL_TEAM_ID=... VERCEL_PROJECT_ID=... [DATABASE_URL=...] \
 *     npx tsx scripts/build-runner-snapshot.ts
 *
 * 1. Creates a sandbox with network on from the managed Python image.
 * 2. Uploads packages/arenabots and every packages/arenabots-* (sources only; the SDK sends them as
 *    one tar stream).
 * 3. Installs CPython 3.12 with uv under /opt/arenabots/python, makes the venv /opt/arenabots/venv
 *    (SANDBOX_PYTHON, shared with the driver), installs the packages plus onnxruntime into it and
 *    makes /opt/arenabots world-readable. Creates the users arena0 / arena1 (no home, no login
 *    shell) and checks a bot user can import everything with that interpreter and sees the
 *    environment versions in envs.json.
 * 4. Runs the SDK's POSIX root tests (run-as, rlimits, --isolate) as root with the venv python;
 *    fails unless every one of them ran and passed.
 * 5. Snapshots with no expiration and prints the id. Tags {envs, pkgHash} go on the build sandbox
 *    (the SDK's snapshot() takes no tags).
 * 6. With DATABASE_URL set, records one creation and the build's CPU in budget_months.
 */
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { Sandbox } from "@vercel/sandbox";
import { siteRoot } from "@/lib/db/site-root";
import { envs } from "@/lib/envs";
import { SANDBOX_PYTHON, SANDBOX_RUNNER_DIR } from "@/lib/runner/sandbox";

/** Base image only: the runner uses its own CPython 3.12 (R15), not the image's Python. */
const IMAGE = "vercel/sandbox/python:3.14";
const PYTHON_VERSION = "3.12";
/** uv keeps the managed CPython under the world-readable runner dir, not root's home. */
const UV_ENV = `export UV_PYTHON_INSTALL_DIR=${SANDBOX_RUNNER_DIR}/python UV_CACHE_DIR=/tmp/uv-cache UV_NO_CONFIG=1`;
const UV_FIND = `UV=$(command -v uv || echo ${SANDBOX_RUNNER_DIR}/uv/uv)`;
const VCPUS = 4;
const BUILD_TIMEOUT_MS = 30 * 60_000;
const STAGE = "/tmp/arenabots-src";
const SRC = "/opt/arenabots-src";
const SKIP_DIRS = new Set(["__pycache__", ".venv", "out", ".pytest_cache", "build", "dist", "node_modules"]);
/**
 * Tests in the two POSIX files that may skip: the Windows-only one, and the cgroup probe (cgroups
 * are best effort; the build log says whether it passed, i.e. whether bots get per-bot cgroups).
 */
const ALLOWED_SKIPS = new Set(["test_run_as_rejected_on_windows", "test_bot_runs_in_its_cgroup"]);
/** These must have run and passed as root. */
const REQUIRED_PASSES = [
  "test_run_as_and_limits_posix",
  "test_limits_applied_posix",
  "test_isolate_ownership_and_mode",
  "test_isolate_cleanup_removes_arena_tmp_files_and_processes",
];

type Upload = { rel: string; content: Buffer };

function collectPackages(repo: string): { pkgs: string[]; files: Upload[] } {
  const root = path.join(repo, "packages");
  const pkgs = fs
    .readdirSync(root, { withFileTypes: true })
    .filter((d) => d.isDirectory() && (d.name === "arenabots" || d.name.startsWith("arenabots-")))
    .map((d) => d.name)
    .sort();
  if (!pkgs.includes("arenabots")) throw new Error("packages/arenabots not found");
  const files: Upload[] = [];
  const walk = (dir: string, rel: string) => {
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
      if (ent.isDirectory()) {
        if (SKIP_DIRS.has(ent.name) || ent.name.endsWith(".egg-info")) continue;
        walk(path.join(dir, ent.name), `${rel}/${ent.name}`);
      } else if (ent.isFile() && !ent.name.endsWith(".pyc")) {
        files.push({ rel: `${rel}/${ent.name}`, content: fs.readFileSync(path.join(dir, ent.name)) });
      }
    }
  };
  for (const p of pkgs) walk(path.join(root, p), p);
  files.sort((a, b) => (a.rel < b.rel ? -1 : 1));
  return { pkgs, files };
}

function pkgHash(files: Upload[]): string {
  const h = createHash("sha256");
  for (const f of files) h.update(f.rel).update("\0").update(createHash("sha256").update(f.content).digest()).update("\0");
  return h.digest("hex").slice(0, 16);
}

async function sh(sbx: Sandbox, label: string, script: string, { sudo = true } = {}): Promise<string> {
  const t0 = Date.now();
  console.log(`\n== ${label}`);
  const r = await sbx.runCommand({ cmd: "sh", args: ["-c", script], sudo });
  const [out, err] = [await r.stdout(), await r.stderr()];
  if (out.trim()) console.log(out.trimEnd());
  if (err.trim()) console.error(err.trimEnd());
  console.log(`-- ${label}: exit ${r.exitCode} in ${((Date.now() - t0) / 1000).toFixed(1)} s`);
  if (r.exitCode !== 0) throw new Error(`${label} failed (exit ${r.exitCode})`);
  return out;
}

function credentials() {
  const { VERCEL_TOKEN: token, VERCEL_TEAM_ID: teamId, VERCEL_PROJECT_ID: projectId } = process.env;
  if (token && teamId && projectId) return { token, teamId, projectId };
  console.warn("VERCEL_TOKEN / VERCEL_TEAM_ID / VERCEL_PROJECT_ID not all set: using the SDK's default credentials (OIDC)");
  return {};
}

async function main() {
  const repo = path.resolve(siteRoot(), "..");
  const { pkgs, files } = collectPackages(repo);
  const hash = pkgHash(files);
  const envTag = envs()
    .map((e) => `${e.name}@${e.version}`)
    .join(",");
  const wantVersions = Object.fromEntries(envs().map((e) => [e.name, String(e.version)]));
  console.log(`packages: ${pkgs.join(" ")} (${files.length} files, pkgHash ${hash}); envs: ${envTag}`);

  const creds = credentials();
  const t0 = Date.now();
  const sbx = await Sandbox.create({
    ...creds,
    image: IMAGE,
    resources: { vcpus: VCPUS },
    timeout: BUILD_TIMEOUT_MS,
    networkPolicy: "allow-all",
    tags: { purpose: "arenabots-runner", envs: envTag, pkgHash: hash },
  });
  console.log(`build sandbox ${sbx.name} (${IMAGE})`);
  let snapshotted = false;
  let snapshotId = "";
  try {
    await sbx.writeFiles(files.map((f) => ({ path: `${STAGE}/${f.rel}`, content: f.content })));
    await sh(sbx, "move sources", `set -eu; rm -rf ${SRC}; mv ${STAGE} ${SRC}; chown -R root:root ${SRC}; chmod -R a+rX ${SRC}`);
    await sh(
      sbx,
      "python 3.12 venv",
      [
        "set -eu",
        "umask 022",
        `mkdir -p ${SANDBOX_RUNNER_DIR}`,
        UV_ENV,
        UV_FIND,
        `if [ ! -x "$UV" ]; then curl -LsSf https://astral.sh/uv/install.sh | env UV_INSTALL_DIR=${SANDBOX_RUNNER_DIR}/uv UV_NO_MODIFY_PATH=1 sh; fi`,
        '"$UV" --version',
        `"$UV" python install ${PYTHON_VERSION}`,
        `rm -rf ${SANDBOX_RUNNER_DIR}/venv`,
        `"$UV" venv --python ${PYTHON_VERSION} --python-preference only-managed ${SANDBOX_RUNNER_DIR}/venv`,
        `"$UV" pip install --python ${SANDBOX_PYTHON} ${pkgs.map((p) => `${SRC}/${p}`).join(" ")} onnxruntime pytest`,
        `chmod -R a+rX ${SANDBOX_RUNNER_DIR}`,
        `${SANDBOX_PYTHON} -V`,
        `${SANDBOX_PYTHON} -c 'import sys; print(sys.prefix, sys.base_prefix)'`,
        `readlink -f ${SANDBOX_PYTHON}`,
      ].join("\n"),
    );
    await sh(
      sbx,
      "users",
      [
        "set -eu",
        "NOLOGIN=$(command -v nologin || echo /usr/sbin/nologin)",
        "for u in arena0 arena1; do",
        '  id "$u" >/dev/null 2>&1 || useradd --system --no-create-home --home-dir /nonexistent --shell "$NOLOGIN" "$u"',
        "done",
        "id arena0; id arena1; id nobody",
      ].join("\n"),
    );
    const versionsOut = await sh(
      sbx,
      "bot user imports",
      `cd / && sudo -u arena0 env HOME=/nonexistent PYTHONNOUSERSITE=1 ${SANDBOX_PYTHON} -c ` +
        `'import json, numpy, onnxruntime; from arenabots import registry; ` +
        `print(json.dumps({n: str(registry.get_env(n).version) for n in registry.available()}))'`,
    );
    const got = JSON.parse(versionsOut.trim().split("\n").pop()!);
    for (const [name, v] of Object.entries(wantVersions)) {
      if (got[name] !== v) throw new Error(`installed ${name} is ${got[name]}, envs.json says ${v}`);
    }
    await sh(
      sbx,
      "POSIX root tests",
      // From / with explicit paths: the tests import the installed package, not the source tree.
      `cd / && ${SANDBOX_PYTHON} -m pytest ${SRC}/arenabots/tests/test_run_as.py ${SRC}/arenabots/tests/test_ladder_job.py -q -rs -p no:cacheprovider --junitxml=/tmp/posix.xml`,
    );
    const report = await sh(
      sbx,
      "test report",
      `${SANDBOX_PYTHON} -c '
import json, xml.etree.ElementTree as ET
out = {"passed": [], "skipped": [], "failed": []}
for tc in ET.parse("/tmp/posix.xml").iter("testcase"):
    kind = "failed" if tc.find("failure") is not None or tc.find("error") is not None else "skipped" if tc.find("skipped") is not None else "passed"
    out[kind].append(tc.get("name"))
print(json.dumps(out))'`,
    );
    const r = JSON.parse(report.trim().split("\n").pop()!) as { passed: string[]; skipped: string[]; failed: string[] };
    const badSkips = r.skipped.filter((n) => !ALLOWED_SKIPS.has(n));
    const missing = REQUIRED_PASSES.filter((n) => !r.passed.includes(n));
    if (r.failed.length || badSkips.length || missing.length) {
      throw new Error(`POSIX tests: failed ${JSON.stringify(r.failed)}, unexpected skips ${JSON.stringify(badSkips)}, missing passes ${JSON.stringify(missing)}`);
    }
    console.log(`POSIX tests: ${r.passed.length} passed, skipped only ${JSON.stringify(r.skipped)}`);
    await sh(sbx, "tidy", [UV_ENV, UV_FIND, `rm -rf ${SRC} /tmp/posix.xml /job /tmp/pytest-of-*`, `"$UV" pip uninstall --python ${SANDBOX_PYTHON} pytest || true`, "rm -rf /tmp/uv-cache"].join("\n"));

    const snap = await sbx.snapshot({ expiration: 0 });
    snapshotted = true;
    console.log(`\nsnapshot ${snap.snapshotId} (status ${snap.status}, ${snap.sizeBytes} bytes) tags envs=${envTag} pkgHash=${hash}`);
    snapshotId = snap.snapshotId;
  } finally {
    if (!snapshotted) await sbx.stop().catch((e) => console.error("stop failed:", e));
    try {
      await meter(sbx.name, creds, Date.now() - t0);
    } catch (e) {
      console.error("metering the build failed (record it by hand):", e);
    }
  }
  console.log(`\nRUNNER_SNAPSHOT_ID=${snapshotId}`);
}

/** Snapshot builds are metered like runs (failed ones too): one creation plus the build's CPU. */
async function meter(name: string, creds: object, wallMs: number) {
  let cpuMs: number | undefined;
  try {
    cpuMs = (await Sandbox.get({ ...creds, name, resume: false })).totalActiveCpuDurationMs;
  } catch (e) {
    console.warn("could not read the build's CPU time:", e);
  }
  // Fallback when the API reports nothing: wall time x vCPUs (an upper bound).
  const charged = cpuMs && cpuMs > 0 ? cpuMs : wallMs * VCPUS;
  console.log(`build CPU ${cpuMs ?? "unreported"} ms (charging ${charged} ms), wall ${wallMs} ms`);
  if (process.env.DATABASE_URL) {
    const { getDb } = await import("@/lib/db");
    const { recordUsage } = await import("@/lib/budget");
    await recordUsage(await getDb(), new Date(), charged, 1);
    console.log("recorded in budget_months");
  }
}

main().then(
  () => process.exit(0),
  (e) => {
    console.error(e);
    process.exit(1);
  },
);
