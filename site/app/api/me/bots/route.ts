import { getDb } from "@/lib/db";
import { handleMyBots } from "@/lib/submissions";

export const dynamic = "force-dynamic";

export async function GET(req: Request) {
  return handleMyBots(await getDb(), req);
}
