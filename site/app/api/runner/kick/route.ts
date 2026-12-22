import { after } from "next/server";
import { getDb } from "@/lib/db";
import { getBlob } from "@/lib/blob";
import { driverFromEnv } from "@/lib/runner/from-env";
import { handleKick } from "@/lib/runner/kick";
import { runOnce } from "@/lib/runner/run";

export const dynamic = "force-dynamic";
/** The run happens in after(), which shares this function's 300 s. */
export const maxDuration = 300;

export async function POST(req: Request) {
  const driver = driverFromEnv();
  return handleKick(req, {
    secret: process.env.KICK_SECRET,
    hasDriver: driver !== null,
    schedule: (fn) => after(fn),
    run: async () =>
      runOnce(await getDb(), getBlob(), driver!, new Date(), {
        snapshotId: driver?.kind === "sandbox" ? process.env.RUNNER_SNAPSHOT_ID : undefined,
      }),
  });
}
