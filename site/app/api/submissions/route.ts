import { getDb } from "@/lib/db";
import { getBlob } from "@/lib/blob";
import { handleCreateSubmission } from "@/lib/submissions";

export const dynamic = "force-dynamic";

export async function POST(req: Request) {
  return handleCreateSubmission(await getDb(), getBlob(), req);
}
