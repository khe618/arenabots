import { randomBytes } from "node:crypto";
import { BlobNotFoundError, del, get, head, put } from "@vercel/blob";
import { generateClientTokenFromReadWriteToken } from "@vercel/blob/client";

export const UPLOAD_TOKEN_TTL_MS = 15 * 60_000;

export type UploadGrant = { clientToken: string; uploadUrl: string };

export interface BlobStore {
  issueUploadToken(pathname: string, maxBytes: number): Promise<UploadGrant>;
  head(pathname: string): Promise<{ size: number } | null>;
  get(pathname: string): Promise<ReadableStream<Uint8Array> | null>;
  put(pathname: string, body: Uint8Array | ReadableStream<Uint8Array>): Promise<void>;
  del(pathname: string): Promise<void>;
}

/**
 * Private Vercel Blob store.
 *
 * Request the CLI must send for the upload (what client `put()` does in @vercel/blob 2.9.0):
 *   PUT {VERCEL_BLOB_API_URL ?? "https://vercel.com/api/blob"}/?pathname=<pathname>
 *   authorization: Bearer <clientToken>
 *   x-vercel-blob-access: private
 *   x-add-random-suffix: 0
 *   x-allow-overwrite: 0         (optional; default is no overwrite)
 *   x-content-type: application/zip
 *   x-api-version: 13
 *   x-content-length: <bytes>    (optional)
 *   body: the zip bytes
 * `uploadUrl` is the full URL including `?pathname=`.
 */
export function vercelBlobStore(token = process.env.BLOB_READ_WRITE_TOKEN as string): BlobStore {
  const opts = { token, access: "private" as const };
  return {
    async issueUploadToken(pathname, maxBytes) {
      const clientToken = await generateClientTokenFromReadWriteToken({
        token,
        pathname,
        maximumSizeInBytes: maxBytes,
        allowedContentTypes: ["application/zip"],
        // Direct calls default to now+30s (only handleUpload defaults to 1h); give slow links time.
        validUntil: Date.now() + UPLOAD_TOKEN_TTL_MS,
      });
      const api = process.env.VERCEL_BLOB_API_URL || "https://vercel.com/api/blob";
      return { clientToken, uploadUrl: `${api}/?${new URLSearchParams({ pathname })}` };
    },
    async head(pathname) {
      try {
        const r = await head(pathname, { token });
        return { size: r.size };
      } catch (e) {
        if (e instanceof BlobNotFoundError) return null;
        throw e;
      }
    },
    async get(pathname) {
      const r = await get(pathname, opts);
      return r && r.statusCode === 200 ? r.stream : null;
    },
    async put(pathname, body) {
      await put(pathname, body as never, { ...opts, allowOverwrite: true, addRandomSuffix: false, contentType: "application/zip" });
    },
    async del(pathname) {
      await del(pathname, { token });
    },
  };
}

export type MemoryBlobStore = BlobStore & {
  /** Dev upload route: validate the opaque token the CLI sent, then store. Returns an HTTP-ish status. */
  acceptUpload(clientToken: string | null, pathname: string, body: Uint8Array, now?: number): number;
};

export function memoryBlobStore(): MemoryBlobStore {
  const files = new Map<string, Uint8Array>();
  const grants = new Map<string, { pathname: string; maxBytes: number; validUntil: number }>();
  const collect = async (body: Uint8Array | ReadableStream<Uint8Array>) =>
    body instanceof Uint8Array ? body : new Uint8Array(await new Response(body).arrayBuffer());
  return {
    async issueUploadToken(pathname, maxBytes) {
      const clientToken = "mem_" + randomBytes(24).toString("base64url");
      grants.set(clientToken, { pathname, maxBytes, validUntil: Date.now() + UPLOAD_TOKEN_TTL_MS });
      return { clientToken, uploadUrl: `/api/dev/blob-upload?${new URLSearchParams({ pathname })}` };
    },
    async head(pathname) {
      const f = files.get(pathname);
      return f ? { size: f.byteLength } : null;
    },
    async get(pathname) {
      const f = files.get(pathname);
      return f ? new Blob([f as BlobPart]).stream() : null;
    },
    async put(pathname, body) {
      files.set(pathname, await collect(body));
    },
    async del(pathname) {
      files.delete(pathname);
    },
    acceptUpload(clientToken, pathname, body, now = Date.now()) {
      const g = clientToken ? grants.get(clientToken) : undefined;
      if (!clientToken || !g || g.pathname !== pathname) return 401;
      if (now > g.validUntil) {
        grants.delete(clientToken);
        return 401;
      }
      if (body.byteLength > g.maxBytes) return 413;
      grants.delete(clientToken); // single use
      files.set(pathname, body);
      return 200;
    },
  };
}

const g = globalThis as unknown as { __arenaMemBlob?: MemoryBlobStore };

/** Vercel Blob when BLOB_READ_WRITE_TOKEN is set; else an in-memory store (local dev only). */
export function getBlob(): BlobStore {
  if (process.env.BLOB_READ_WRITE_TOKEN) return vercelBlobStore();
  if (process.env.VERCEL || process.env.NODE_ENV === "production") throw new Error("BLOB_READ_WRITE_TOKEN is not set");
  return getMemoryBlob();
}

export function getMemoryBlob(): MemoryBlobStore {
  return (g.__arenaMemBlob ??= memoryBlobStore());
}
