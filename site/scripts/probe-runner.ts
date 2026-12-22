/**
 * One real sandbox run against RUNNER_SNAPSHOT_ID: a house-vs-house series (2 seeds) in the first
 * environment of envs.json, through the production sandboxDriver. Prints the results summary,
 * replay sizes, CPU and the driver's phase timings. Touches no database. Costs one sandbox creation.
 *
 *   RUNNER_SNAPSHOT_ID=snap_... VERCEL_TOKEN=... VERCEL_TEAM_ID=... VERCEL_PROJECT_ID=... \
 *     npx tsx scripts/probe-runner.ts [timeBoxS]
 */
import { randomUUID } from "node:crypto";
import { envs } from "@/lib/envs";
import { sandboxDriver } from "@/lib/runner/sandbox";

async function main() {
  const e = envs()[0];
  const house = e.house_bots.map((h) => `house:${h}`);
  const a = house[0];
  const b = house[1] ?? house[0];
  const timeBoxS = Number(process.argv[2] ?? 60);
  const job = {
    env: e.name,
    env_version: e.version,
    time_box_s: timeBoxS,
    items: [{ id: randomUUID(), kind: "series", bots: [a, b], names: [a, b], seeds: [1, 2] }],
  };
  const files = new Map([["job.json", new TextEncoder().encode(JSON.stringify(job))]]);
  const t0 = Date.now();
  const out = await sandboxDriver().run(files, timeBoxS);
  console.log(JSON.stringify(out.results, null, 1).slice(0, 4000));
  for (const [k, v] of out.replays) console.log(`replay ${k}: ${v.byteLength} bytes`);
  console.log(`sandbox ${out.sandboxId}: cpuMs ${out.cpuMs}, wall ${Date.now() - t0} ms`);
}

main().then(
  () => process.exit(0),
  (e) => {
    console.error(e);
    process.exit(1);
  },
);
