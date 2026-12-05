import { getMemoryBlob } from "@/lib/blob";

export const dynamic = "force-dynamic";

/** Dev-only stand-in for the Vercel Blob upload endpoint (same request the CLI sends to real Blob). */
export async function PUT(req: Request) {
  if (process.env.NODE_ENV === "production" || process.env.BLOB_READ_WRITE_TOKEN) {
    return new Response("not found", { status: 404 });
  }
  const pathname = new URL(req.url).searchParams.get("pathname");
  const auth = req.headers.get("authorization")?.match(/^Bearer\s+(\S+)$/i)?.[1] ?? null;
  if (!pathname) return Response.json({ error: "pathname required" }, { status: 400 });
  const body = new Uint8Array(await req.arrayBuffer());
  const status = getMemoryBlob().acceptUpload(auth, pathname, body);
  return Response.json(status === 200 ? { pathname } : { error: "rejected" }, { status });
}
